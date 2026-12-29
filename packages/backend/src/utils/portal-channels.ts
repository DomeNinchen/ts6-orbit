import { portalChannelOptions } from '@ts6/common';
import type { PortalChannel, PrismaClient } from '../generated/prisma/client.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { TSApiError } from '../middleware/error-handler.js';
import { recordChange } from './change-log.js';
import { getChangeLogSettings } from './change-log-settings.js';
import { getPortalSettings } from './portal.js';

// The portal function "Own channel" (#706): what the portal route and the job for empty channels share.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TICK_MS = 10 * 60_000;

export interface ChannelRow {
  cid: number;
  pid: number;
  name: string;
  topic: string;
  hasPassword: boolean;
  clients: number;
  /** -1 while somebody is in it or in a channel below it; counted anew from every start of the virtual server. */
  secondsEmpty: number;
}

const rows = (r: unknown): any[] => (Array.isArray(r) ? r : r ? [r] : []);

export async function readChannels(client: Pick<WebQueryClient, 'execute'>, sid: number): Promise<ChannelRow[]> {
  return rows(await client.execute(sid, 'channellist', { '-topic': '', '-flags': '', '-secondsempty': '' })).map((c) => ({
    cid: Number(c.cid),
    pid: Number(c.pid),
    name: String(c.channel_name ?? ''),
    topic: String(c.channel_topic ?? ''),
    hasPassword: String(c.channel_flag_password) === '1',
    clients: Number(c.total_clients) || 0,
    secondsEmpty: Number(c.seconds_empty ?? -1),
  }));
}

/** The channel and every channel below it: what deleting it takes along. */
function withBelow(channels: ChannelRow[], cid: number): ChannelRow[] {
  return [...channels.filter((c) => c.cid === cid), ...channels.filter((c) => c.pid === cid).flatMap((c) => withBelow(channels, c.cid))];
}

/** People in the channel and in every channel below it: deleting it puts all of them out. */
export const peopleIn = (channels: ChannelRow[], cid: number): number => withBelow(channels, cid).reduce((n, c) => n + c.clients, 0);

/** For how long nobody has used any of them; a channel created below it counts from its creation. */
export const emptyFor = (channels: ChannelRow[], cid: number): number => Math.min(...withBelow(channels, cid).map((c) => c.secondsEmpty));

/** Whether somebody else's own channel lies below this one: then it is not deleted for being empty. */
export async function holdsAnother(prisma: PrismaClient, own: PortalChannel, channels: ChannelRow[]): Promise<boolean> {
  const below = withBelow(channels, own.cid).map((c) => c.cid).filter((cid) => cid !== own.cid);
  return below.length > 0 && await prisma.portalChannel.count({ where: { serverConfigId: own.serverConfigId, sid: own.sid, cid: { in: below } } }) > 0;
}

export async function channelUidOf(client: Pick<WebQueryClient, 'execute'>, sid: number, cid: number): Promise<string> {
  return String(rows(await client.execute(sid, 'channelinfo', { cid }))[0]?.channel_unique_identifier ?? '');
}

/** The own channel as it is now, or null: deleted in TeamSpeak, or its id belongs to another channel by now. */
export async function liveChannel(prisma: PrismaClient, pool: ConnectionPool, own: PortalChannel, channels: ChannelRow[]): Promise<ChannelRow | null> {
  const channel = channels.find((c) => c.cid === own.cid);
  if (!channel) return null;
  const { serverConfigId, sid, cid, cldbid } = own;
  const uid = await channelUidOf(pool.getClient(serverConfigId), sid, cid).catch((err) => {
    // Deleted just now.
    if (err instanceof TSApiError && err.code === 768) return null;
    throw err;
  });
  if (uid === null) return null;
  if (own.channelUid) return own.channelUid === uid ? channel : null;
  // An admin switched the entry to a restored channel: that one is new, so its owner needs the channel group again.
  const cgid = portalChannelOptions(await getPortalSettings(prisma, serverConfigId, sid)).channelGroupId;
  try {
    if (cgid) await pool.getBotClient(serverConfigId).executePost(sid, 'setclientchannelgroup', { cgid, cid, cldbid });
    // Only now, so that a refused group is tried again next time.
    await prisma.portalChannel.updateMany({ where: { id: own.id, cid, channelUid: '' }, data: { channelUid: uid } });
  } catch (err) {
    console.warn(`[Portal] The owner of the restored own channel ${cid} on ${serverConfigId}/${sid} did not get the channel group: ${tsText(err)}`);
  }
  return channel;
}

/** TeamSpeak's reason, with the permission it asks for, for the manager's log. */
export const tsText = (err: any): string => (err instanceof TSApiError ? `${err.message} (${err.code}${err.failedPermission ? ` ${err.failedPermission}` : ''})` : String(err?.message ?? err));

/**
 * After a snapshot was put back: every channel and every client has a new id then, but both kept their unique
 * identifiers (measured on 6.0.0-beta15), so the entries find them again. `mapping`: TeamSpeak's old and new channel ids.
 */
export async function followDeployedChannels(prisma: PrismaClient, client: Pick<WebQueryClient, 'execute'>, serverConfigId: number, sid: number, mapping: Array<{ ocid: number; ncid: number }>): Promise<void> {
  const vs = { serverConfigId, sid };
  const newDbid = async (uid: string) => Number(rows(await client.execute(sid, 'clientgetdbidfromuid', { cluid: uid }).catch(() => []))[0]?.cldbid) || null;
  const missing = await prisma.portalChannel.findMany({ where: { ...vs, channelUid: { not: '' } } });
  const likely = new Set(missing.map((o) => o.cid));
  // The ones with the id it had first: usually that is it, and the many others need not be asked for.
  for (const { ncid: cid } of [...mapping].sort((a, b) => Number(likely.has(b.ocid)) - Number(likely.has(a.ocid)))) {
    if (missing.length === 0) break;
    const channelUid = await channelUidOf(client, sid, cid).catch((err) => {
      if (!(err instanceof TSApiError) || err.code === -1) throw err;
      console.warn(`[Portal] Channel ${cid} on ${serverConfigId}/${sid} could not be compared with the own channels: ${tsText(err)}`);
      return '';
    });
    const at = missing.findIndex((o) => o.channelUid === channelUid);
    if (at < 0) continue;
    const [{ id, uid }] = missing.splice(at, 1);
    const cldbid = await newDbid(uid);
    await prisma.portalChannel.updateMany({ where: { id, channelUid }, data: { cid, ...(cldbid && { cldbid }) } });
  }
  // Whoever is signed in to the portal; the others get theirs with the next code.
  for (const user of await prisma.portalUser.findMany({ where: { ...vs, refreshTokens: { some: {} } }, select: { id: true, uid: true } })) {
    const cldbid = await newDbid(user.uid);
    if (cldbid) await prisma.portalUser.updateMany({ where: { id: user.id }, data: { cldbid } });
  }
}

/**
 * When somebody was last in it. TeamSpeak only knows that since the virtual server started, so the stored
 * time counts until TeamSpeak names a later one.
 */
export function lastUse(own: Pick<PortalChannel, 'lastUsedAt' | 'checkedAt'>, secondsEmpty: number, uptimeSeconds: number, now: Date): Date {
  if (secondsEmpty < 0) return now;
  const startedAt = now.getTime() - uptimeSeconds * 1000;
  const later = (at: number) => new Date(Math.max(own.lastUsedAt.getTime(), at));
  // Empty for less time than the server runs: somebody was in it since the start.
  if (secondsEmpty < uptimeSeconds - 60) return later(now.getTime() - secondsEmpty * 1000);
  // Nobody watched for a while before the start (this app was off): it may have been used then, so count from the start.
  return startedAt - own.checkedAt.getTime() > HOUR ? later(startedAt) : own.lastUsedAt;
}

/** When an empty own channel is deleted, or null when empty ones stay. */
export function deletionTime(lastUsedAt: Date, deleteEmptyDays: number): Date | null {
  return deleteEmptyDays > 0 ? new Date(lastUsedAt.getTime() + deleteEmptyDays * DAY) : null;
}

/** The change-log entry for a deletion nobody clicked, like the one for an expired temporary group. */
async function logDeletion(prisma: PrismaClient, own: PortalChannel, name: string, days: number, startedAt: number): Promise<void> {
  if (!(await getChangeLogSettings(prisma).catch(() => null))?.enabled) return;
  recordChange(prisma, {
    createdAt: new Date(startedAt), userId: null, username: 'system', role: 'system', ip: null,
    method: 'DELETE', area: 'portal', routePattern: '/portal/channel (empty)',
    serverConfigId: own.serverConfigId, virtualServerId: own.sid, targetId: String(own.cid),
    body: JSON.stringify({ channel: name, owner: own.nickname, uid: own.uid, emptyDays: days }),
    status: 'ok', httpStatus: 200, errorMessage: null, durationMs: Date.now() - startedAt, loggedToTeamSpeak: false, changes: null,
  });
}

/** One virtual server: notes when each own channel was last used and deletes those empty for too long. */
async function checkServer(prisma: PrismaClient, pool: ConnectionPool, own: PortalChannel[], uptimeSeconds: number, now: Date): Promise<void> {
  const { serverConfigId, sid } = own[0];
  const client = pool.getClient(serverConfigId);
  const [channels, settings] = await Promise.all([readChannels(client, sid), getPortalSettings(prisma, serverConfigId, sid)]);
  // With the function switched off the channels stay (his decision 6).
  const days = settings.enabled && settings.features.channel?.enabled ? portalChannelOptions(settings).deleteEmptyDays : 0;
  for (const row of own) {
    try {
      await checkChannel(prisma, pool, row, channels, days, uptimeSeconds, now);
    } catch (err) {
      // No answer at all: the others would only wait for one as well. A refusal concerns this channel alone.
      if (!(err instanceof TSApiError) || err.code === -1) throw err;
      // 772: somebody has joined in the meantime.
      if (err.code !== 772) console.warn(`[Portal] Own channel ${row.cid} on ${serverConfigId}/${sid} could not be checked or deleted: ${tsText(err)}`);
    }
  }
}

async function checkChannel(prisma: PrismaClient, pool: ConnectionPool, row: PortalChannel, channels: ChannelRow[], days: number, uptimeSeconds: number, now: Date): Promise<void> {
  // Gone in TeamSpeak: the entry stays, so that it can be switched to the channel a snapshot brings back.
  if (!channels.some((c) => c.cid === row.cid)) return;
  const lastUsedAt = lastUse(row, emptyFor(channels, row.cid), uptimeSeconds, now);
  await prisma.portalChannel.updateMany({ where: { id: row.id }, data: { lastUsedAt, checkedAt: now } });
  const due = deletionTime(lastUsedAt, days);
  if (row.channelUid && (!due || due > now)) return;
  const channel = await liveChannel(prisma, pool, row, channels);
  if (!channel || !due || due > now || await holdsAnother(prisma, row, channels)) return;
  const startedAt = Date.now();
  // force=0: TeamSpeak refuses when somebody has joined in the meantime.
  await pool.getBotClient(row.serverConfigId).executePost(row.sid, 'channeldelete', { cid: row.cid, force: 0 });
  await prisma.portalChannel.deleteMany({ where: { id: row.id, cid: row.cid } });
  await logDeletion(prisma, row, channel.name, days, startedAt);
}

export async function portalChannelPass(prisma: PrismaClient, pool: ConnectionPool, now = new Date()): Promise<void> {
  const all = await prisma.portalChannel.findMany();
  for (const serverConfigId of new Set(all.map((c) => c.serverConfigId))) {
    const failed = (where: string) => (err: unknown) => { console.warn(`[Portal] Own channels of connection ${where} could not be checked: ${tsText(err)}`); };
    // Unreachable or disabled: the next pass tries again. Not a stopped server: asking it would start it halfway.
    const servers = rows(await pool.tryGetClient(serverConfigId)?.execute(0, 'serverlist').catch(failed(String(serverConfigId)))).filter((s) => String(s.virtualserver_status) === 'online');
    for (const server of servers) {
      const sid = Number(server.virtualserver_id);
      const own = all.filter((c) => c.serverConfigId === serverConfigId && c.sid === sid);
      if (own.length > 0) await checkServer(prisma, pool, own, Number(server.virtualserver_uptime) || 0, now).catch(failed(`${serverConfigId}/${sid}`));
    }
  }
}

export function startPortalChannelJob(prisma: PrismaClient, pool: ConnectionPool): { stop(): Promise<void> } {
  let running: Promise<void> | null = null;
  const tick = () => {
    running ??= portalChannelPass(prisma, pool)
      .catch((err) => console.warn(`[Portal] Check of the own channels failed: ${err.message}`))
      .finally(() => { running = null; });
  };
  tick();
  const timer = setInterval(tick, TICK_MS);
  timer.unref?.();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
