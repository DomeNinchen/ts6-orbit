// Stage 3: bring single server or channel groups back from a snapshot with normal commands
// (servergroupadd + servergroupaddperm), so TeamSpeak checks the caller's rights,
// unlike serversnapshotdeploy. The group gets a NEW id (TeamSpeak never reuses one), which is stored
// (restored-ids.ts); what still names the old id in the manager is listed (id-references.ts). Measured on 6.0.0-beta13.1: a taken
// name answers 1282, a name over 30 characters 1541, an unknown permission 2562; a new group comes
// with a few permissions of its own; channel groups ignore negated/skip.
import { GROUP_NAME_MAX } from '@ts6/common';
import type {
  SnapshotGroupKind,
  SnapshotPermValue,
  SnapshotRestoreGroupChoice,
  SnapshotRestoreOutcome,
  SnapshotRestorePermFailure,
} from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { isForeign, type ParsedSnapshot, type SnapshotGroup } from './ts-snapshot.js';
import { loadReferences, readLiveServer, referencesTo, type QueryClient, type References } from './id-references.js';
import { RestoredIds, type RestoreSource } from './restored-ids.js';

const DUPLICATE = 1282;
const CLIENT_GONE = 512;
const ALREADY_MEMBER = 2561;

export const codeOf = (err: unknown) => (err as { code?: number })?.code;
export const isGone = (err: unknown) => codeOf(err) === CLIENT_GONE;
/** No answer (-1), or the manager's address counts as a flood (524, 3329): asking on only makes it worse. */
export const isStopped = (err: unknown) => [-1, 524, 3329].includes(codeOf(err) ?? 0);
export const messageOf = (err: unknown) => {
  const e = err as { code?: number; message?: string; failedPermission?: string };
  // On 6.0.0-beta15.1 the flood protection just closes the connection at first; error 524 comes later.
  if (e.code === -1) return `TeamSpeak gave no answer (${e.message}). Either it cannot be reached, or its flood protection stopped the manager: then its address is missing in query_ip_allowlist.txt`;
  return `${e.message ?? String(err)}${e.code !== undefined && e.code > 0 ? ` (${e.code}${e.failedPermission ? `, ${e.failedPermission}` : ''})` : ''}`;
};

/**
 * Sets or removes several permissions of one group or channel with one command: TeamSpeak takes them as a list and
 * sets none when it refuses one of them (measured on 6.0.0-beta15.1), so such a list is halved until the rest is through.
 * `stopped`: TeamSpeak does not answer any more, so nothing was sent after that.
 */
export async function sendPerms(client: QueryClient, sid: number, command: string, rows: Array<Record<string, unknown> & { permsid: string }>): Promise<{ failures: SnapshotRestorePermFailure[]; stopped?: string }> {
  if (rows.length === 0) return { failures: [] };
  const failed = (list: typeof rows, message: string) => list.map((r) => ({ perm: r.permsid, message }));
  try {
    await (rows.length === 1 ? client.execute(sid, command, rows[0]) : client.executeJsonBody(sid, command, rows));
    return { failures: [] };
  } catch (err) {
    if (isStopped(err)) return { failures: failed(rows, messageOf(err)), stopped: messageOf(err) };
    if (rows.length === 1) return { failures: failed(rows, messageOf(err)) };
    const half = rows.length >> 1;
    const first = await sendPerms(client, sid, command, rows.slice(0, half));
    if (first.stopped !== undefined) return { ...first, failures: [...first.failures, ...failed(rows.slice(half), first.stopped)] };
    const second = await sendPerms(client, sid, command, rows.slice(half));
    return { ...second, failures: [...first.failures, ...second.failures] };
  }
}

/**
 * Gives a new group or channel exactly the wanted permissions: it starts with a few of its own, and those not wanted go.
 */
export async function setExactPerms(
  client: QueryClient, sid: number, cmd: { addPerm: string; delPerm: string; permList: string; id: string }, id: number, wanted: Map<string, SnapshotPermValue>, flags: boolean,
): Promise<{ failures: SnapshotRestorePermFailure[]; stopped?: string }> {
  const added = await sendPerms(client, sid, cmd.addPerm, [...wanted].map(([permsid, v]) => ({
    [cmd.id]: id, permsid, permvalue: v.value, ...(flags ? { permnegated: v.negated ? 1 : 0, permskip: v.skip ? 1 : 0 } : {}),
  })));
  if (added.stopped !== undefined) return added;
  try {
    const has: Array<{ permsid: string }> = await client.execute(sid, cmd.permList, { [cmd.id]: id, '-permsid': '' });
    const removed = await sendPerms(client, sid, cmd.delPerm, has.filter((p) => !wanted.has(p.permsid)).map((p) => ({ [cmd.id]: id, permsid: p.permsid })));
    return { ...removed, failures: [...added.failures, ...removed.failures] };
  } catch (err) {
    return { failures: [...added.failures, { perm: '*', message: messageOf(err) }], ...(isStopped(err) ? { stopped: messageOf(err) } : {}) };
  }
}

export const GROUP_CMD = {
  serverGroup: { list: 'servergrouplist', add: 'servergroupadd', del: 'servergroupdel', addPerm: 'servergroupaddperm', delPerm: 'servergroupdelperm', permList: 'servergrouppermlist', id: 'sgid' },
  channelGroup: { list: 'channelgrouplist', add: 'channelgroupadd', del: 'channelgroupdel', addPerm: 'channelgroupaddperm', delPerm: 'channelgroupdelperm', permList: 'channelgrouppermlist', id: 'cgid' },
} as const;

export interface RestoreOptions {
  dryRun?: boolean;
  username?: string;
  /**
   * The caller knows that the snapshot is from another server; one set up from this one's snapshot has the
   * same unique id. A string says which running one: two set up from the same snapshot share unique id and ids.
   */
  otherServer?: boolean | string;
  /** Takes the outcomes as they come, so that a caller still has them when TeamSpeak stops answering midway. */
  into?: SnapshotRestoreOutcome[];
  /**
   * There are other channels, which keep their place: the first of several new ones goes above the next one of
   * the snapshot that is there, or to the end, not above everything.
   */
  append?: boolean;
  /** Told when TeamSpeak stopped answering: what came after that was not tried. */
  onStopped?: (message: string) => void;
}

/**
 * What the restore of groups and of channels both need: the stored new ids and the places naming old
 * ones. `source` names the snapshot's server in the stored ids.
 */
export async function restoreBook(client: QueryClient, prisma: PrismaClient, configId: number, sid: number, snap: ParsedSnapshot, opts: RestoreOptions): Promise<{ ids: RestoredIds; refs: References; foreign: boolean; source: RestoreSource }> {
  const server = await readLiveServer(client, sid);
  // The ids in another server's snapshot are not the ones this server's settings mean.
  const foreign = !!opts.otherServer || isForeign(snap, server.uid);
  // shortcut: files of two servers with the same unique id count as one server; tell them apart by the file once somebody needs it
  const uid = typeof opts.otherServer === 'string' ? `${opts.otherServer}:${snap.uid}` : foreign && snap.uid === server.uid ? `copy:${snap.uid}` : snap.uid;
  const source = { uid, name: foreign ? snap.server.virtualserver_name ?? '' : '' };
  const [ids, refs] = await Promise.all([RestoredIds.load(prisma, configId, sid, server.uid), foreign ? [] : loadReferences(prisma, configId, sid, server)]);
  return { ids, refs, foreign, source };
}

/**
 * The database id a client of the snapshot has now; fails with isGone when it is not in the client database any more.
 * Only the unique id tells who it is: a deployed snapshot gives every client a new database id, also on a server
 * that was set up from it and shares the snapshot's server id, and so does coming back after a deletion.
 */
export function clientFinder(client: QueryClient, sid: number, snap: ParsedSnapshot): (cldbid: number) => Promise<number> {
  const found = new Map<number, Promise<number>>();
  const find = async (cldbid: number) => {
    const cluid = snap.clients.get(cldbid)?.uid;
    const [now] = cluid ? await client.execute(sid, 'clientgetdbidfromuid', { cluid }) : [];
    if (!now) throw Object.assign(new Error('Unknown client'), { code: CLIENT_GONE });
    return Number(now.cldbid);
  };
  return (cldbid) => {
    if (!found.has(cldbid)) found.set(cldbid, find(cldbid));
    return found.get(cldbid)!;
  };
}

/** The name a choice creates the group under, or null when the replacement name is not usable. */
function nameFor(choice: SnapshotRestoreGroupChoice, group: SnapshotGroup): string | null {
  if (choice.newName === undefined) return group.name;
  const name = String(choice.newName).trim();
  return name && [...name].length <= GROUP_NAME_MAX ? name : null; // TeamSpeak counts characters: 30 emoji fit
}

/**
 * Previews (dryRun) or restores the chosen groups, one after another, each with its own outcome.
 * A group whose id is still on the server, or that is back already under a new one, is left alone;
 * a taken name is skipped unless the choice names another one. Permissions that fail are reported
 * and the group is kept; once TeamSpeak stops answering, the rest fails without another command. Out of another server's snapshot only the name says whether a group is there.
 */
export async function restoreGroups(
  client: QueryClient,
  prisma: PrismaClient,
  configId: number,
  sid: number,
  snap: ParsedSnapshot,
  choices: SnapshotRestoreGroupChoice[],
  opts: RestoreOptions & { members?: boolean },
): Promise<SnapshotRestoreOutcome[]> {
  const { ids, refs, foreign, source } = await restoreBook(client, prisma, configId, sid, snap, opts);
  const live: Record<SnapshotGroupKind, { ids: Set<number>; names: Set<string> } | undefined> = { serverGroup: undefined, channelGroup: undefined };
  const liveOf = async (kind: SnapshotGroupKind) => {
    if (!live[kind]) {
      const rows: Array<Record<string, string>> = await client.execute(sid, GROUP_CMD[kind].list);
      // Only regular groups (type 1) are restored, and names only clash among those.
      const regular = rows.filter((r) => String(r.type) === '1');
      live[kind] = { ids: new Set(regular.map((r) => Number(r[GROUP_CMD[kind].id]))), names: new Set(regular.map((r) => r.name)) };
    }
    return live[kind]!;
  };

  // Who held a channel group, in the channels that are on the server now. A channel that comes back brings its own (snapshot-restore-channels.ts).
  let channels: Set<number> | undefined;
  const heldIn = async (cgid: number) => {
    const held = [...snap.channelGroupMembers].flatMap(([oldCid, who]) => [...who].filter(([, group]) => group === cgid).map(([cldbid]) => ({ oldCid, cldbid })));
    if (!held.length) return [];
    channels ??= new Set((await client.execute(sid, 'channellist')).map((r: Record<string, string>) => Number(r.cid)));
    return held.flatMap(({ oldCid, cldbid }) => {
      const cid = channels!.has(oldCid) ? oldCid : ids.current(source.uid, 'channel', oldCid, (x) => channels!.has(x));
      return typeof cid === 'number' ? [{ cid, cldbid }] : [];
    });
  };

  const clientNow = clientFinder(client, sid, snap);
  const outcomes = opts.into ?? [];
  let stopped: string | undefined;
  for (const choice of choices) {
    const kind = choice.kind;
    const group = (kind === 'serverGroup' ? snap.serverGroups : snap.channelGroups).get(Number(choice.id));
    const base = { kind, oldId: Number(choice.id), name: group?.name ?? '', permissions: group?.perms.size ?? 0 };
    if (!group) { outcomes.push({ ...base, status: 'skipped', reason: 'not-in-snapshot', references: [] }); continue; }
    if (stopped !== undefined) { outcomes.push({ ...base, status: 'failed', message: stopped, references: [] }); continue; }
    // Another server's clients are not this one's members.
    const held: Array<{ cid?: number; cldbid: number }> = foreign ? [] : kind === 'channelGroup' ? await heldIn(group.id) : (snap.serverGroupMembers.get(group.id) ?? []).map((cldbid) => ({ cldbid }));
    const members: SnapshotRestoreOutcome['members'] = foreign ? undefined : { inSnapshot: held.length };
    const name = nameFor(choice, group);
    const createdAs = name !== null && name !== group.name ? name : undefined;
    const now = await liveOf(kind);
    const isLive = (id: number) => now.ids.has(id);
    const referencesNow = (newId?: number) => referencesTo(refs, kind, ids.former(kind, group.id, isLive), newId);
    const references = referencesNow();
    if (name === null) { outcomes.push({ ...base, status: 'skipped', reason: 'invalid-name', members, references }); continue; }
    if (!foreign && now.ids.has(group.id)) { outcomes.push({ ...base, status: 'skipped', reason: 'still-exists', members, references: [] }); continue; }
    const back = ids.current(source.uid, kind, group.id, isLive);
    if (back === 'ambiguous') { outcomes.push({ ...base, status: 'skipped', reason: 'ambiguous', members, references }); continue; }
    if (back !== undefined) { outcomes.push({ ...base, status: 'skipped', reason: 'already-restored', newId: back, members, references: referencesNow(back) }); continue; }
    if (now.names.has(name)) {
      outcomes.push({ ...base, status: opts.dryRun ? 'name-taken' : 'skipped', ...(opts.dryRun ? {} : { reason: 'name-taken' as const }), createdAs, members, references });
      continue;
    }
    if (opts.dryRun) { now.names.add(name); outcomes.push({ ...base, status: 'ready', createdAs, members, references }); continue; }

    let newId: number;
    try {
      const created = await client.execute(sid, GROUP_CMD[kind].add, { name });
      newId = Number((Array.isArray(created) ? created[0] : created)?.[GROUP_CMD[kind].id]);
      if (!Number.isInteger(newId) || newId <= 0) throw new Error('TeamSpeak returned no id for the new group');
    } catch (err) {
      if (codeOf(err) === DUPLICATE) { now.names.add(name); outcomes.push({ ...base, status: 'skipped', reason: 'name-taken', createdAs, members, references }); }
      else outcomes.push({ ...base, status: 'failed', message: messageOf(err), createdAs, members, references });
      if (isStopped(err)) stopped = messageOf(err);
      continue;
    }
    now.ids.add(newId);
    now.names.add(name);
    await ids.add(source, kind, group.id, newId, name, opts.username ?? '');

    const perms = await setExactPerms(client, sid, GROUP_CMD[kind], newId, group.perms, kind === 'serverGroup');
    const permFailures = perms.failures;
    stopped = perms.stopped;

    if (members && opts.members) {
      Object.assign(members, { added: 0, missing: 0, failed: stopped === undefined ? 0 : held.length, ...(stopped === undefined ? {} : { message: stopped }), ...(kind === 'channelGroup' ? { kept: 0 } : {}) });
      for (const [i, { cid, cldbid: before }] of (stopped === undefined ? held : []).entries()) {
        try {
          const cldbid = await clientNow(before);
          if (cid === undefined) await client.execute(sid, 'servergroupaddclient', { sgid: newId, cldbid });
          // A client has one channel group per channel: what it was given there since stays.
          else if ((await client.execute(sid, 'channelgroupclientlist', { cid, cldbid })).length) { members.kept!++; continue; }
          else await client.execute(sid, 'setclientchannelgroup', { cgid: newId, cid, cldbid });
          members.added!++;
        } catch (err) {
          if (codeOf(err) === ALREADY_MEMBER) members.added!++;
          else if (isGone(err)) members.missing!++;
          else {
            members.failed!++;
            members.message ??= messageOf(err);
            if (isStopped(err)) { members.failed! += held.length - i - 1; stopped = messageOf(err); break; }
          }
        }
      }
    }
    outcomes.push({ ...base, status: 'created', newId, createdAs, ...(permFailures.length ? { permFailures } : {}), members, references: referencesNow(newId) });
  }
  if (stopped !== undefined) opts.onStopped?.(stopped);
  return outcomes;
}
