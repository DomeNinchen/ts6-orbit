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

/** People in the channel and in every channel below it: deleting it puts all of them out. */
export function peopleIn(channels: ChannelRow[], cid: number): number {
  return channels.reduce((n, c) => n + (c.cid === cid ? c.clients : c.pid === cid ? peopleIn(channels, c.cid) : 0), 0);
}

export async function channelUidOf(client: Pick<WebQueryClient, 'execute'>, sid: number, cid: number): Promise<string> {
  return String(rows(await client.execute(sid, 'channelinfo', { cid }))[0]?.channel_unique_identifier ?? '');
}

/** The own channel as it is now, or null: deleted in TeamSpeak, or its id belongs to another channel by now. */
export async function liveChannel(prisma: PrismaClient, client: Pick<WebQueryClient, 'execute'>, own: PortalChannel, channels: ChannelRow[]): Promise<ChannelRow | null> {
  const channel = channels.find((c) => c.cid === own.cid);
  if (!channel) return null;
  const uid = await channelUidOf(client, own.sid, own.cid);
  // Empty after an admin switched the entry to a restored channel.
  if (!own.channelUid) await prisma.portalChannel.update({ where: { id: own.id }, data: { channelUid: uid } });
  return !own.channelUid || own.channelUid === uid ? channel : null;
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
    const channel = channels.find((c) => c.cid === row.cid);
    // Gone in TeamSpeak: the entry stays, so that it can be switched to the channel a snapshot brings back.
    if (!channel) continue;
    const lastUsedAt = lastUse(row, channel.secondsEmpty, uptimeSeconds, now);
    await prisma.portalChannel.updateMany({ where: { id: row.id }, data: { lastUsedAt, checkedAt: now } });
    const due = deletionTime(lastUsedAt, days);
    if (!due || due > now || !(await liveChannel(prisma, client, row, channels))) continue;
    const startedAt = Date.now();
    try {
      // force=0: TeamSpeak refuses when somebody has joined in the meantime.
      await pool.getBotClient(serverConfigId).executePost(sid, 'channeldelete', { cid: row.cid, force: 0 });
    } catch (err) {
      if (!(err instanceof TSApiError)) throw err;
      if (err.code !== 772) console.warn(`[Portal] Empty own channel ${row.cid} on ${serverConfigId}/${sid} could not be deleted: ${err.message} (${err.code})`);
      continue;
    }
    await prisma.portalChannel.deleteMany({ where: { id: row.id, cid: row.cid } });
    await logDeletion(prisma, row, channel.name, days, startedAt);
  }
}

export async function portalChannelPass(prisma: PrismaClient, pool: ConnectionPool, now = new Date()): Promise<void> {
  const all = await prisma.portalChannel.findMany();
  for (const serverConfigId of new Set(all.map((c) => c.serverConfigId))) {
    try {
      // Unreachable or disabled: the next pass tries again. Not a stopped server: asking it would start it halfway.
      const servers = rows(await pool.tryGetClient(serverConfigId)?.execute(0, 'serverlist')).filter((s) => String(s.virtualserver_status) === 'online');
      for (const server of servers) {
        const own = all.filter((c) => c.serverConfigId === serverConfigId && c.sid === Number(server.virtualserver_id));
        if (own.length > 0) await checkServer(prisma, pool, own, Number(server.virtualserver_uptime) || 0, now);
      }
    } catch (err: any) {
      console.warn(`[Portal] Own channels of connection ${serverConfigId} could not be checked: ${err?.message ?? err}`);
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
