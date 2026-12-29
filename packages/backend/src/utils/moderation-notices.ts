import { clipNotice, isWarningActive, TEMP_GROUP_EXPIRED_NOTICE_WAIT_MS, TEMP_GROUP_SUBJECT_MAX, type ModerationWarningNotice } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { TSApiError } from '../middleware/error-handler.js';
import { tsReason } from './moderation-complaints.js';

// Tells a client about a warning (#703) or an answer to a ticket (#706): online by private message, offline by offline message at once and by private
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

/** Sends a text to a client; never throws, what it is about counts either way. `subject`: of the offline message. */
export async function tellClient(client: WebQueryClient, sid: number, uid: string, text: string, subject = text): Promise<{ notice: ModerationWarningNotice; pending: boolean }> {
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
    await client.executeJsonBody(sid, 'messageadd', { cluid: uid, subject: clipNotice(subject, TEMP_GROUP_SUBJECT_MAX), message: text });
    notice.sent.push('offline');
  } catch (err) { errors.push(tsReason(err)); }
  return { notice: { ...notice, ...(pending && { waiting: true }), ...(errors.length > 0 && { error: errors.join('; ') }) }, pending };
}

export function parseNotice(json: string | null): ModerationWarningNotice | null {
  if (!json) return null;
  try { return JSON.parse(json) as ModerationWarningNotice; } catch { return null; }
}

/** A private message that waits for its client. */
export interface WaitingMessage {
  serverConfigId: number;
  sid: number;
  uid: string;
  text: string;
  since: Date;
  notice: ModerationWarningNotice | null;
  /** It says nothing useful any more. */
  over: boolean;
  /** Stores how it ended; it no longer waits then. */
  finish(notice: ModerationWarningNotice): Promise<unknown>;
}

export async function waitingWarnings(prisma: PrismaClient, now = Date.now()): Promise<WaitingMessage[]> {
  const rows = await prisma.moderationWarning.findMany({ where: { pendingNotice: { not: null } }, orderBy: { id: 'asc' } });
  return rows.map((row) => ({
    serverConfigId: row.serverConfigId, sid: row.sid, uid: row.clientUid, text: row.pendingNotice!, since: row.createdAt, notice: parseNotice(row.notice),
    over: !isWarningActive(row, now),
    finish: (n) => prisma.moderationWarning.updateMany({ where: { id: row.id }, data: { pendingNotice: null, notice: JSON.stringify(n) } }),
  }));
}

/** Sends the private messages whose client is back. `running`: the virtual servers ("connection:sid") that may be asked. */
export async function deliverWaiting(pool: Pick<ConnectionPool, 'tryGetClient'>, running: Set<string>, messages: WaitingMessage[], now = Date.now()): Promise<void> {
  const servers = new Map<string, Map<string, number[]> | null>();
  for (const m of messages) {
    const { waiting: _, ...before } = m.notice ?? { at: m.since.toISOString(), sent: [] };
    if (m.over || now - m.since.getTime() > TEMP_GROUP_EXPIRED_NOTICE_WAIT_MS) { await m.finish(before); continue; }
    const client = pool.tryGetClient(m.serverConfigId);
    const key = `${m.serverConfigId}:${m.sid}`;
    if (!client || !running.has(key)) continue;
    if (!servers.has(key)) {
      servers.set(key, await onlineClients(client, m.sid).catch((err) => {
        console.warn(`[Notices] ${key}: messages wait, the client list could not be read: ${tsReason(err)}`);
        return null;
      }));
    }
    const clids = servers.get(key)?.get(m.uid);
    if (!clids) continue;
    try {
      await sendPrivate(client, m.sid, clids, m.text);
      await m.finish({ ...before, sent: [...before.sent, 'message'], messageAt: new Date().toISOString(), error: undefined });
    } catch (err) {
      if (!mayPass(err)) await m.finish({ ...before, error: tsReason(err) });
      // While TeamSpeak refuses for flooding, every further message only makes it worse.
      else if (err instanceof TSApiError && [524, 3329].includes(err.code)) servers.set(key, null);
    }
  }
}
