// Clears a virtual server (#714): channels, groups, permissions and music bots. Measured on 6.0.0-beta15.1: the default
// channel answers 775 and the default groups 2564, everything else of type 1 goes. Groups for query logins are never
// touched: without theirs the manager would have no rights left on the server.
import crypto from 'node:crypto';
import type { CleanupScope, ServerCleanupItem, ServerCleanupKept, ServerCleanupResult, SnapshotObjectKind } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { forgetServerGroups } from './forget-groups.js';
import { loadReferences, readLiveServer, referencesTo, type QueryClient } from './id-references.js';
import { GROUP_CMD, isStopped, messageOf, setExactPerms } from './snapshot-restore.js';
import { CHANNEL_PERMS } from './snapshot-restore-channels.js';
import type { ParsedSnapshot } from './ts-snapshot.js';

const REGULAR = 1;
type Row = Record<string, unknown>;
const rows = (answer: unknown): Row[] => (Array.isArray(answer) ? answer : []);
const ids = (list: unknown) => String(list ?? '').split(',').map(Number);

export interface CleanupTarget {
  client: QueryClient;
  prisma: PrismaClient;
  configId: number;
  sid: number;
  /** The virtual server as it is now. */
  live: () => Promise<ParsedSnapshot>;
  removeBot: (id: number) => Promise<void>;
}

/** The regular groups of the manager's own login and of every query login connected now: one that belongs to a user has its rights from there. */
async function loginGroups(client: QueryClient, sid: number): Promise<Set<number>> {
  const [me] = rows(await client.execute(sid, 'whoami'));
  const own = rows(await client.execute(sid, 'servergroupsbyclientid', { cldbid: me?.client_database_id })).map((g) => Number(g.sgid));
  const others = rows(await client.execute(sid, 'clientlist', { '-groups': '' })).filter((c) => Number(c.client_type) === 1).flatMap((c) => ids(c.client_servergroups));
  return new Set([...own, ...others]);
}

/** What such a clean-up would do now; changes nothing. */
export async function planCleanup({ client, prisma, configId, sid, live }: CleanupTarget, scopes: CleanupScope[]): Promise<ServerCleanupResult> {
  const wants = (scope: CleanupScope) => scopes.includes(scope);
  const [info] = rows(await client.execute(sid, 'serverinfo'));
  const channels = rows(await client.execute(sid, 'channellist', { '-flags': '' }));
  const groups = { serverGroup: rows(await client.execute(sid, 'servergrouplist')), channelGroup: rows(await client.execute(sid, 'channelgrouplist')) };
  const logins = await loginGroups(client, sid);
  const now = await live();
  const items: ServerCleanupItem[] = [];
  const kept: ServerCleanupKept[] = [];
  const clear = (kind: SnapshotObjectKind, id: number, name: string, parent?: number) => {
    const permissions = now[`${kind}s`].get(id)?.perms.size ?? 0;
    if (wants('permissions') && permissions > 0) items.push({ kind, id, name, action: 'clear', permissions, ...(parent === undefined ? {} : { parent }), status: 'ready' });
  };

  if (wants('musicBots')) {
    const bots = await prisma.musicBot.findMany({ where: { serverConfigId: configId, voicePort: Number(info.virtualserver_port) }, select: { id: true, name: true }, orderBy: { id: 'asc' } });
    items.push(...bots.map((b): ServerCleanupItem => ({ kind: 'musicBot', ...b, action: 'delete', status: 'ready' })));
  }

  const parents = new Map(channels.map((c) => [Number(c.cid), Number(c.pid)]));
  const standing = channels.find((c) => Number(c.channel_flag_default) === 1);
  const line = new Set<number>(); // the default channel and what it is below of
  for (let id = Number(standing?.cid ?? 0); id !== 0 && !line.has(id); id = parents.get(id) ?? 0) line.add(id);
  for (const c of channels) {
    const [id, parent, name] = [Number(c.cid), Number(c.pid), String(c.channel_name)];
    if (wants('channels') && !line.has(id)) {
      items.push({ kind: 'channel', id, parent, name, action: 'delete', clients: Number(c.total_clients) || 0, status: 'ready' });
      continue;
    }
    if (wants('channels')) kept.push({ kind: 'channel', id, name, reason: c === standing ? 'default' : 'above-default' });
    clear('channel', id, name, parent);
  }

  const defaults = {
    serverGroup: [Number(info.virtualserver_default_server_group)],
    channelGroup: [Number(info.virtualserver_default_channel_group), Number(info.virtualserver_default_channel_admin_group)],
  };
  for (const kind of ['serverGroup', 'channelGroup'] as const) {
    for (const g of groups[kind].filter((x) => Number(x.type) === REGULAR)) {
      const [id, name] = [Number(g[GROUP_CMD[kind].id]), String(g.name)];
      const asked = wants(`${kind}s`);
      if (kind === 'serverGroup' && logins.has(id) && !defaults.serverGroup.includes(id)) {
        if (asked || wants('permissions')) kept.push({ kind, id, name, reason: 'query-login' });
      } else if (asked && !defaults[kind].includes(id)) items.push({ kind, id, name, action: 'delete', status: 'ready' });
      else {
        if (asked) kept.push({ kind, id, name, reason: 'default' });
        clear(kind, id, name);
      }
    }
  }

  const refs = await loadReferences(prisma, configId, sid, await readLiveServer(client, sid));
  const goingBots = new Set(items.filter((i) => i.kind === 'musicBot').map((i) => `music-bot:${i.id}:defaultChannel`));
  const references = items.flatMap(({ kind, id, name, action }) => (kind === 'musicBot' || action === 'clear' ? []
    : referencesTo(refs, kind, [id]).filter((r) => !goingBots.has(r.key)).map((r) => ({ ...r, kind, name }))));
  const hash = crypto.createHash('sha256').update(JSON.stringify(items.map((i) => [i.kind, i.id, i.name, i.action]))).digest('hex').slice(0, 16);
  return { dryRun: true, serverName: String(info.virtualserver_name), hash, items, kept, references };
}

/** Carries out a plan (its items get their status), and nothing besides. */
export async function runCleanup({ client, prisma, configId, sid, removeBot }: CleanupTarget, plan: ServerCleanupResult): Promise<ServerCleanupResult> {
  let stopped: string | undefined;
  /** One command for these items: a channel goes with everything below it. */
  const step = async (list: ServerCleanupItem[], work: () => Promise<unknown>) => {
    let result: Pick<ServerCleanupItem, 'status' | 'message'> = { status: 'skipped' };
    if (stopped === undefined) {
      try { await work(); result = { status: 'done' }; } catch (err) {
        result = { status: 'failed', message: messageOf(err) };
        if (isStopped(err)) stopped = result.message;
      }
    }
    for (const item of list) Object.assign(item, result);
  };
  const going = (kind: ServerCleanupItem['kind']) => plan.items.filter((i) => i.kind === kind && i.action === 'delete');

  for (const bot of going('musicBot')) await step([bot], () => removeBot(bot.id));

  const channels = new Map(going('channel').map((c) => [c.id, c]));
  const topOf = (c: ServerCleanupItem): ServerCleanupItem => { const above = channels.get(c.parent!); return above ? topOf(above) : c; };
  const trees = new Map<ServerCleanupItem, ServerCleanupItem[]>();
  for (const c of channels.values()) { const top = topOf(c); trees.set(top, [...trees.get(top) ?? [], c]); }
  for (const [top, tree] of trees) await step(tree, () => client.execute(sid, 'channeldelete', { cid: top.id, force: 1 }));

  for (const kind of ['serverGroup', 'channelGroup'] as const) {
    const { del, id: key } = GROUP_CMD[kind];
    for (const group of going(kind)) await step([group], () => client.execute(sid, del, { [key]: group.id, force: 1 }));
  }
  await forgetServerGroups(prisma, configId, sid, going('serverGroup').filter((g) => g.status === 'done').map((g) => g.id));

  for (const item of plan.items.filter((i) => i.action === 'clear')) {
    const kind = item.kind as SnapshotObjectKind;
    await step([item], async () => {
      const { failures, stopped: silent } = await setExactPerms(client, sid, kind === 'channel' ? CHANNEL_PERMS : GROUP_CMD[kind], item.id, new Map(), false);
      stopped = silent;
      if (failures.length) throw new Error(failures.slice(0, 5).map((f) => `${f.perm}: ${f.message}`).join('; '));
    });
  }
  return { ...plan, dryRun: false, ...(stopped === undefined ? {} : { stopped }) };
}

/** The virtual server as it would be after the clean-up: for the preview of a deploy that clears it first. */
export function asCleared(plan: ServerCleanupResult, client: QueryClient, live: () => Promise<ParsedSnapshot>): { client: QueryClient; live: () => Promise<ParsedSnapshot> } {
  const gone = (kind: ServerCleanupItem['kind']) => new Set(plan.items.filter((i) => i.kind === kind && i.action === 'delete').map((i) => i.id));
  const lists: Record<string, [string, Set<number>]> = { channellist: ['cid', gone('channel')], servergrouplist: ['sgid', gone('serverGroup')], channelgrouplist: ['cgid', gone('channelGroup')] };
  return {
    client: {
      executeJsonBody: (sid, command, body) => client.executeJsonBody(sid, command, body),
      execute: async (sid, command, params) => {
        const answer = await client.execute(sid, command, params);
        const list = lists[command];
        return list ? rows(answer).filter((row) => !list[1].has(Number(row[list[0]]))) : answer;
      },
    },
    live: async () => {
      const now = await live();
      for (const { kind, id, action } of plan.items) {
        if (kind === 'musicBot') continue;
        const map: Map<number, { perms: Map<string, unknown> }> = now[`${kind}s` as const];
        if (action === 'delete') map.delete(id); else map.get(id)?.perms.clear();
      }
      return now;
    },
  };
}
