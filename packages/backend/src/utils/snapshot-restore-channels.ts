// Stage 4: bring deleted channels back from a snapshot with normal commands (channelcreate +
// channeladdperm), with their place in the tree. Measured on 6.0.0-beta13.1:
// channel_order = the id of the channel above (0 = first) works on create; a taken name under the
// same parent answers 771, an unknown parent 768, an unknown position 779; TeamSpeak hashes any
// channel_password it is given again, so a snapshot's hash cannot be set back; channel permissions
// ignore negated/skip; a new channel comes with two permissions of its own.
import { CHANNEL_NAME_MAX } from '@ts6/common';
import type { SnapshotMigrateChannelChoice, SnapshotRestoreChannelChoice, SnapshotRestoreOutcome, SnapshotRestorePermFailure } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { ParsedSnapshot, SnapshotChannel } from './ts-snapshot.js';
import { acquireChannelCreateLock } from './channel-create-lock.js';
import { clientFinder, codeOf, isGone, isStopped, messageOf, restoreBook, setExactPerms, type RestoreOptions } from './snapshot-restore.js';
import { referencesTo, type QueryClient } from './id-references.js';
import type { CurrentId } from './restored-ids.js';

const NAME_TAKEN = 771;
const ALREADY_THERE = 770;
export const CHANNEL_PERMS = { addPerm: 'channeladdperm', delPerm: 'channeldelperm', permList: 'channelpermlist', id: 'cid' };
const NO_QUOTA = '4294967295'; // what TeamSpeak reports for a channel without a storage quota

/** The snapshot fields a channel is created with; empty ones are left to TeamSpeak's default. */
export const CHANNEL_CREATE_FIELDS = [
  'channel_topic', 'channel_description', 'channel_name_phonetic', 'channel_codec', 'channel_codec_quality',
  'channel_codec_latency_factor', 'channel_codec_is_unencrypted', 'channel_maxclients', 'channel_maxfamilyclients',
  'channel_flag_maxclients_unlimited', 'channel_flag_maxfamilyclients_unlimited', 'channel_flag_maxfamilyclients_inherited',
  'channel_flag_permanent', 'channel_flag_semi_permanent', 'channel_banner_gfx_url', 'channel_banner_mode', 'channel_storage_quota',
] as const;

/** Says what a new channel is anyway; naming the first three asks for a right of its own all the same (measured on 6.0.0-beta15). */
export const atDefault = (f: Record<string, string>, field: string) =>
  (field === 'channel_maxclients' && f.channel_flag_maxclients_unlimited === '1')
  || (field === 'channel_maxfamilyclients' && (f.channel_flag_maxfamilyclients_unlimited === '1' || f.channel_flag_maxfamilyclients_inherited === '1'))
  || (field === 'channel_banner_mode' && f.channel_banner_mode === '0' && !f.channel_banner_gfx_url)
  || (field === 'channel_storage_quota' && f.channel_storage_quota === NO_QUOTA);

/** The deleted channels above `id` (closest first) that must come back before it; stops at one that is there, also under a new id. */
function deletedAncestors(snap: ParsedSnapshot, now: (id: number) => CurrentId, id: number): number[] {
  const out: number[] = [];
  for (let pid = snap.channels.get(id)?.pid ?? 0; pid && now(pid) === undefined && snap.channels.has(pid) && out.length < 1000; pid = snap.channels.get(pid)!.pid) out.push(pid);
  return out;
}

/** Depth from the top level, so parents are created before their children. */
function depth(snap: ParsedSnapshot, id: number): number {
  let d = 0;
  for (let pid = snap.channels.get(id)?.pid ?? 0; pid && snap.channels.has(pid) && d < 1000; pid = snap.channels.get(pid)!.pid) d++;
  return d;
}

/** Siblings in their snapshot order: a channel's `order` is the id of the one above it. */
export function snapshotOrder(snap: ParsedSnapshot, ids: number[]): number[] {
  const left = new Set(ids);
  const out: number[] = [];
  while (left.size) {
    // the next one sits below something already placed, or below nothing that is still to come
    const next = [...left].find((id) => !left.has(snap.channels.get(id)!.order)) ?? [...left][0];
    out.push(next);
    left.delete(next);
  }
  return out;
}

/**
 * Previews (dryRun) or restores deleted channels with their fields and permissions, and the channel group and
 * permissions single clients had in them (not out of another server's snapshot). A chosen channel
 * whose parent was deleted too brings that parent along (role `parent`); a preview also offers the
 * deleted subchannels (role `child`), which a run restores only when they are listed. A channel that
 * had a password gets the new one from the choice, or none. Out of another server's snapshot a channel
 * counts as there when one of its name is under the same-named parent.
 */
export async function restoreChannels(...args: Parameters<typeof restoreLocked>): Promise<SnapshotRestoreOutcome[]> {
  const [, , configId, sid, , , opts] = args;
  // Taken before the server is read: a run that waited for another one has to see what that one created.
  const release = opts.dryRun ? null : await acquireChannelCreateLock(`${configId}:${sid}`);
  try { return await restoreLocked(...args); } finally { release?.(); }
}

async function restoreLocked(
  client: QueryClient,
  prisma: PrismaClient,
  configId: number,
  sid: number,
  snap: ParsedSnapshot,
  choices: SnapshotRestoreChannelChoice[],
  opts: RestoreOptions,
): Promise<SnapshotRestoreOutcome[]> {
  const { ids, refs, foreign, source } = await restoreBook(client, prisma, configId, sid, snap, opts);
  const rows: Array<Record<string, string>> = await client.execute(sid, 'channellist');
  const live = new Map(rows.map((r) => [Number(r.cid), { pid: Number(r.pid), name: r.channel_name }]));
  // The channel on the server now for one of the snapshot: itself, or what it was restored as (in an earlier run too).
  const restored = (id: number) => ids.current(source.uid, 'channel', id, (x) => live.has(x));
  const now = (id: number): CurrentId => (!foreign && live.has(id) ? id : restored(id) ?? (foreign ? sameNamed(id) : undefined));
  const sameNamed = (id: number): number | undefined => {
    const c = snap.channels.get(id);
    const parent = !c ? undefined : c.pid === 0 ? 0 : now(c.pid);
    return parent === undefined ? undefined : [...live].find(([, l]) => l.pid === parent && l.name === c!.fields.channel_name)?.[0];
  };
  /** The place right above the next channel of the snapshot that is under this parent. Only for the first one there, so the places as they were read still hold. */
  const aboveNext = (c: SnapshotChannel, parent: number): number | undefined => {
    const next = snapshotOrder(snap, [...snap.channels.values()].filter((x) => x.pid === c.pid && x.id !== c.id).map((x) => x.id)).map(now).find((id) => typeof id === 'number' && live.get(id)?.pid === parent);
    const row = rows.find((r) => Number(r.cid) === next);
    return row && Number(row.channel_order);
  };
  const referencesNow = (id: number, newId?: number) => referencesTo(refs, 'channel', ids.former('channel', id, (x) => live.has(x)), newId);
  const outcomes = opts.into ?? [];
  // Another server's clients are not this one's.
  const clientsOf = (id: number) => (foreign ? [] : [...new Set([...(snap.channelGroupMembers.get(id)?.keys() ?? []), ...(snap.channelClientPerms.get(id)?.keys() ?? [])])]);
  const base = (c: SnapshotChannel) => {
    const inSnapshot = clientsOf(c.id).length;
    return { kind: 'channel' as const, oldId: c.id, name: c.fields.channel_name, permissions: c.perms.size, parentOldId: c.pid, ...(inSnapshot ? { clients: { inSnapshot } } : {}) };
  };

  let stopped: string | undefined; // TeamSpeak does not answer any more: the rest fails without another command
  const clientNow = clientFinder(client, sid, snap);
  let channelGroups: Set<number> | undefined;
  /** Gives the clients of the snapshot's channel their channel group and permissions in the new one again. */
  const restoreClients = async (oldId: number, cid: number): Promise<SnapshotRestoreOutcome['clients']> => {
    const cldbids = clientsOf(oldId);
    if (!cldbids.length) return undefined;
    if (stopped !== undefined) return { inSnapshot: cldbids.length, restored: 0, missing: 0, failures: [{ perm: '', message: stopped, reason: 'stopped' }] };
    const failures: SnapshotRestorePermFailure[] = [];
    let restored = 0;
    let missing = 0;
    try {
      channelGroups ??= new Set((await client.execute(sid, 'channelgrouplist')).map((r: Record<string, string>) => Number(r.cgid)));
      for (const before of cldbids) {
        const failed = (what: string, failure: Omit<SnapshotRestorePermFailure, 'perm'>) => failures.push({ perm: `${snap.clients.get(before)?.name ?? ''} (#${before}): ${what}`, ...failure });
        const failedBefore = failures.length;
        const run = async (what: string, command: string, params: Record<string, unknown>) => {
          try { await client.execute(sid, command, { cid, ...params }); } catch (err) { if (isGone(err) || isStopped(err)) throw err; failed(what, { message: messageOf(err) }); }
        };
        try {
          const cldbid = await clientNow(before);
          const cgid = snap.channelGroupMembers.get(oldId)?.get(before);
          if (cgid !== undefined) {
            const what = snap.channelGroups.get(cgid)?.name ?? `#${cgid}`;
            const group = channelGroups.has(cgid) ? cgid : ids.current(source.uid, 'channelGroup', cgid, (x) => channelGroups!.has(x));
            if (typeof group === 'number') await run(what, 'setclientchannelgroup', { cldbid, cgid: group });
            else failed(what, { message: '', reason: group === 'ambiguous' ? 'group-ambiguous' : 'group-missing' });
          }
          for (const [perm, v] of snap.channelClientPerms.get(oldId)?.get(before) ?? []) await run(perm, 'channelclientaddperm', { cldbid, permsid: perm, permvalue: v.value });
          if (failures.length === failedBefore) restored++;
        } catch (err) {
          if (!isGone(err)) throw err;
          missing++;
        }
      }
    } catch (err) {
      // The channel stays, and what was done until here is told.
      failures.push({ perm: '', message: messageOf(err), reason: 'stopped' });
      if (isStopped(err)) stopped = messageOf(err);
    }
    return { inSnapshot: cldbids.length, restored, missing, ...(failures.length ? { failures } : {}) };
  };

  const plan = new Map<number, { choice: SnapshotRestoreChannelChoice; role?: 'parent' | 'child' }>();
  for (const choice of choices) {
    const c = snap.channels.get(Number(choice.id));
    if (!c) { outcomes.push({ kind: 'channel', oldId: Number(choice.id), name: '', permissions: 0, status: 'skipped', reason: 'not-in-snapshot', references: [] }); continue; }
    if (!foreign && live.has(c.id)) { outcomes.push({ ...base(c), status: 'skipped', reason: 'still-exists', references: [] }); continue; }
    const back = restored(c.id);
    if (back === 'ambiguous') { outcomes.push({ ...base(c), status: 'skipped', reason: 'ambiguous', references: referencesNow(c.id) }); continue; }
    if (back !== undefined) { outcomes.push({ ...base(c), status: 'skipped', reason: 'already-restored', newId: back, references: referencesNow(c.id, back) }); continue; }
    plan.set(c.id, { choice });
  }
  for (const id of [...plan.keys()]) {
    for (const pid of deletedAncestors(snap, now, id)) if (!plan.has(pid)) plan.set(pid, { choice: { id: pid }, role: 'parent' });
  }
  if (opts.dryRun) {
    // the preview offers every deleted channel below one that is coming back
    for (const c of snap.channels.values()) {
      if (plan.has(c.id) || now(c.id) !== undefined) continue;
      const above = [c.pid, ...deletedAncestors(snap, now, c.pid)].filter(Boolean);
      if (above.every((pid) => now(pid) === undefined) && above.some((pid) => plan.has(pid) && plan.get(pid)!.role !== 'parent')) {
        plan.set(c.id, { choice: { id: c.id }, role: 'child' });
      }
    }
  }

  // parents first; siblings in their snapshot order so "below" points at one already there
  const byDepth = new Map<number, number[]>();
  for (const id of plan.keys()) { const d = depth(snap, id); byDepth.set(d, [...(byDepth.get(d) ?? []), id]); }
  const ordered = [...byDepth.keys()].sort((a, b) => a - b).flatMap((d) => snapshotOrder(snap, byDepth.get(d)!));

  let created = 0;
  const skipped = new Set<number>();
  // Did not come although it should have, maybe under another name: what belongs below it must not land in a same-named channel instead.
  const nowhere = new Set<number>();
  let me: { clid: number; cid: number } | null = null;
  try {
    if (!opts.dryRun && ordered.length) {
      const who = (await client.execute(sid, 'whoami'))?.[0];
      if (who) me = { clid: Number(who.client_id), cid: Number(who.client_channel_id) };
    }
    for (const id of ordered) {
      const c = snap.channels.get(id)!;
      const { choice, role } = plan.get(id)!;
      if (stopped !== undefined) { outcomes.push({ ...base(c), status: 'failed', message: stopped, references: [], ...(role ? { role } : {}) }); continue; }
      const references = referencesNow(c.id);
      const hadPassword = c.fields.channel_flag_password === '1';
      const password = hadPassword ? (typeof choice.password === 'string' && choice.password !== '' ? 'set' as const : 'none' as const) : undefined;
      const extra = { references, ...(role ? { role } : {}), ...(password ? { password } : {}), ...(c.fields.channel_flag_default === '1' ? { defaultDropped: true as const } : {}) };
      const name = choice.newName === undefined ? c.fields.channel_name : String(choice.newName).trim();
      const createdAs = name !== c.fields.channel_name ? name : undefined;
      const skip = (reason: SnapshotRestoreOutcome['reason']) => {
        skipped.add(c.id);
        if (reason !== 'name-taken' || createdAs !== undefined) nowhere.add(c.id);
        outcomes.push({ ...base(c), status: 'skipped', reason, createdAs, ...extra });
      };
      if (!name || [...name].length > CHANNEL_NAME_MAX) { skip('invalid-name'); continue; }
      // where it goes: the parent as it is now (still there, created a moment ago, or - in a preview - about to be)
      const parentComing = opts.dryRun && plan.has(c.pid) && !skipped.has(c.pid);
      const parent = c.pid === 0 ? 0 : parentComing ? -c.pid : nowhere.has(c.pid) ? null : now(c.pid) ?? null; // negative: only planned so far
      if (parent === 'ambiguous') { skip('ambiguous'); continue; }
      if (parent === null) { skip('parent-missing'); continue; }
      if ([...live.values()].some((l) => l.pid === parent && l.name === name)) {
        if (opts.dryRun) { skipped.add(c.id); if (createdAs !== undefined) nowhere.add(c.id); outcomes.push({ ...base(c), status: 'name-taken', createdAs, ...extra }); } else skip('name-taken');
        continue;
      }
      if (opts.dryRun) { live.set(-c.id, { pid: parent, name }); outcomes.push({ ...base(c), status: 'ready', createdAs, ...extra }); continue; }
      // The page asked before; the target may have changed since. Never open by accident.
      if (opts.otherServer && password === 'none' && (choice as SnapshotMigrateChannelChoice).noPassword !== true) { skip('password-undecided'); continue; }

      const params: Record<string, unknown> = { channel_name: name, cpid: parent };
      for (const f of CHANNEL_CREATE_FIELDS) if (c.fields[f] !== '' && c.fields[f] !== undefined && !atDefault(c.fields, f)) params[f] = c.fields[f];
      // A channel that is neither permanent nor semi-permanent would vanish the moment it is empty.
      if (params.channel_flag_permanent !== '1' && params.channel_flag_semi_permanent !== '1') params.channel_flag_permanent = 1;
      const first = opts.append ? aboveNext(c, parent) : 0;
      const below = c.order === 0 ? first : now(c.order);
      // left out, it goes to the end: a position next to a channel under another parent is refused (779)
      if (typeof below === 'number' && (below === 0 || live.get(below)?.pid === parent)) params.channel_order = below;
      if (password === 'set') params.channel_password = choice.password;

      let newId: number;
      try {
        const answer = await client.execute(sid, 'channelcreate', params);
        newId = Number((Array.isArray(answer) ? answer[0] : answer)?.cid);
        if (!Number.isInteger(newId) || newId <= 0) {
          // TS6 sometimes answers a bare "ok" without the cid (measured 2026-11-10); the name was free, so it finds it.
          const fresh: Array<Record<string, string>> = await client.execute(sid, 'channellist');
          newId = Number(fresh.find((x) => x.channel_name === name && Number(x.pid) === parent)?.cid);
          if (!Number.isInteger(newId) || newId <= 0) throw new Error('TeamSpeak did not say which channel it created');
        }
      } catch (err) {
        if (codeOf(err) === NAME_TAKEN) skip('name-taken');
        else { skipped.add(c.id); nowhere.add(c.id); outcomes.push({ ...base(c), status: 'failed', message: messageOf(err), createdAs, ...extra }); }
        if (isStopped(err)) stopped = messageOf(err);
        continue;
      }
      created++;
      live.set(newId, { pid: parent, name });
      await ids.add(source, 'channel', c.id, newId, name, opts.username ?? '');

      const perms = await setExactPerms(client, sid, CHANNEL_PERMS, newId, c.perms, false);
      const permFailures = perms.failures;
      stopped = perms.stopped;
      const clients = await restoreClients(c.id, newId);
      outcomes.push({ ...base(c), status: 'created', newId, createdAs, ...(permFailures.length ? { permFailures } : {}), ...(clients ? { clients } : {}), ...extra, references: referencesNow(c.id, newId) });
    }
  } finally {
    // TeamSpeak moved the query client into each channel it created; put it back where it was.
    if (me && created && stopped === undefined) {
      try { await client.execute(sid, 'clientmove', { clid: me.clid, cid: me.cid }); } catch (err) { if (codeOf(err) !== ALREADY_THERE) console.warn(`[SnapshotRestore] Could not move the query client back: ${messageOf(err)}`); }
    }
  }
  if (stopped !== undefined) opts.onStopped?.(stopped);
  return outcomes;
}
