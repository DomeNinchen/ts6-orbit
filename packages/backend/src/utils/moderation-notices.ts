import { clipNotice, isWarningActive, TEMP_GROUP_EXPIRED_NOTICE_WAIT_MS, TEMP_GROUP_SUBJECT_MAX, type ModerationWarningNotice } from '@ts6/common';
import type { ModerationWarning, PrismaClient } from '../generated/prisma/client.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { TSApiError } from '../middleware/error-handler.js';
import { tsReason } from './moderation-complaints.js';

// Tells a client about a warning (#703): online by private message, offline by offline message at once and by private
// message when the client is back - TeamSpeak does not announce an offline message. As for temporary groups.
// Sent as a JSON body: in the address, a long text with umlauts is more than TeamSpeak takes.

/** Every connection of each client on the virtual server. */
async function onlineClients(client: WebQueryClient, sid: number): Promise<Map<string, number[]>> {
  const list = await client.execute(sid, 'clientlist', { '-uid': '' }) as Array<Record<string, unknown>>;
  const online = new Map<string, number[]>();
  for (const c of Array.isArray(list) ? list : []) {
    if (String(c.client_type) !== '0') continue;
    const uid = String(c.client_unique_identifier);
    online.set(uid, [...(online.get(uid) ?? []), Number(c.clid)]);
  }
  return online;
}

/** One private message per connection; it counts as sent when one arrived. */
async function sendPrivate(client: WebQueryClient, sid: number, clids: number[], msg: string): Promise<void> {
  let failed: unknown;
  let arrived = false;
  for (const target of clids) {
    try {
      await client.executeJsonBody(sid, 'sendtextmessage', { targetmode: 1, target, msg });
      arrived = true;
    } catch (err) { failed = err; }
  }
  if (!arrived) throw failed;
}

/** No answer, gone between the list and the message (1540 for an unknown clid), or the flood protection: a later pass can still deliver it. */
const mayPass = (err: unknown) => !(err instanceof TSApiError) || [-1, 512, 524, 1540, 3329].includes(err.code);

/** Sends what a new warning says; never throws, the warning counts either way. */
export async function tellWarned(client: WebQueryClient, sid: number, uid: string, text: string): Promise<{ notice: ModerationWarningNotice; pending: boolean }> {
  const notice: ModerationWarningNotice = { at: new Date().toISOString(), sent: [] };
  const errors: string[] = [];
  let here: number[] | undefined;
  let pending = true;
  try {
    here = (await onlineClients(client, sid)).get(uid);
    if (here) {
      await sendPrivate(client, sid, here, text);
      return { notice: { ...notice, sent: ['message'] }, pending: false };
    }
  } catch (err) {
    errors.push(tsReason(err));
    pending = !here || mayPass(err);
  }
  // Offline, or the private message did not get through.
  try {
    await client.executeJsonBody(sid, 'messageadd', { cluid: uid, subject: clipNotice(text, TEMP_GROUP_SUBJECT_MAX), message: text });
    notice.sent.push('offline');
  } catch (err) { errors.push(tsReason(err)); }
  return { notice: { ...notice, ...(pending && { waiting: true }), ...(errors.length > 0 && { error: errors.join('; ') }) }, pending };
}

export function parseWarningNotice(json: string | null): ModerationWarningNotice | null {
  if (!json) return null;
  try { return JSON.parse(json) as ModerationWarningNotice; } catch { return null; }
}

/** The private messages that wait for their client. `running`: the virtual servers ("connection:sid") that may be asked. */
export async function sendPendingNotices(prisma: PrismaClient, pool: Pick<ConnectionPool, 'tryGetClient'>, running: Set<string>, now = Date.now()): Promise<void> {
  const rows = await prisma.moderationWarning.findMany({ where: { pendingNotice: { not: null } }, orderBy: { id: 'asc' } });
  const servers = new Map<string, Map<string, number[]> | null>();
  const finish = async (row: ModerationWarning, patch: Partial<ModerationWarningNotice>) => {
    const { waiting: _, ...before } = parseWarningNotice(row.notice) ?? { at: row.createdAt.toISOString(), sent: [] };
    await prisma.moderationWarning.updateMany({ where: { id: row.id }, data: { pendingNotice: null, notice: JSON.stringify({ ...before, ...patch }) } });
  };
  for (const row of rows) {
    // Lifted, expired or a month old: it says nothing useful any more.
    if (!isWarningActive(row, now) || now - row.createdAt.getTime() > TEMP_GROUP_EXPIRED_NOTICE_WAIT_MS) { await finish(row, {}); continue; }
    const client = pool.tryGetClient(row.serverConfigId);
    const key = `${row.serverConfigId}:${row.sid}`;
    if (!client || !running.has(key)) continue;
    if (!servers.has(key)) {
      servers.set(key, await onlineClients(client, row.sid).catch((err) => {
        console.warn(`[Moderation] ${key}: notices wait, the client list could not be read: ${tsReason(err)}`);
        return null;
      }));
    }
    const clids = servers.get(key)?.get(row.clientUid);
    if (!clids) continue;
    try {
      await sendPrivate(client, row.sid, clids, row.pendingNotice!);
      await finish(row, { sent: [...(parseWarningNotice(row.notice)?.sent ?? []), 'message'], messageAt: new Date().toISOString(), error: undefined });
    } catch (err) {
      if (!mayPass(err)) await finish(row, { error: tsReason(err) });
      // While TeamSpeak refuses for flooding, every further message only makes it worse.
      else if (err instanceof TSApiError && [524, 3329].includes(err.code)) servers.set(key, null);
    }
  }
}
