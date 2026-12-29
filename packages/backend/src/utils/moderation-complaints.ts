import type { PrismaClient } from '../generated/prisma/client.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { TSApiError } from '../middleware/error-handler.js';
import { createReportCase, getModerationSettings, type VsRef } from './moderation.js';

// TeamSpeak's complaints as moderation cases (#703). Measured on TeamSpeak 6.0.0-beta15: a row names both clients by
// database id only and has no id of its own; there is one per reporter and client; the text may be empty; and
// TeamSpeak drops a complaint by itself after virtualserver_complain_remove_time (an hour by default). So they are
// read once a minute and kept here, and taken off TeamSpeak once their case is done.

interface Complaint { tcldbid: string; tname: string; fcldbid: string; fname: string; message: string; timestamp: string }

const vsKey = (vs: VsRef) => `${vs.serverConfigId}:${vs.sid}`;
const keyOf = (vs: VsRef, c: Complaint) => `${vsKey(vs)}:${c.tcldbid}:${c.fcldbid}:${c.timestamp}`;

/** TeamSpeak's words, with the permission it names. */
export const tsReason = (err: any): string => `${err?.message ?? err}${err instanceof TSApiError && err.failedPermission ? ` (${err.failedPermission})` : ''}`;

/** Why the complaints of a virtual server could not be handled at the last try; shown above the cases. */
const problems = new Map<string, string>();
export const complaintsProblem = (vs: VsRef): string | undefined => problems.get(vsKey(vs));

function note(vs: VsRef, err: unknown): void {
  const key = vsKey(vs);
  if (!err) { problems.delete(key); return; }
  const reason = tsReason(err);
  if (problems.get(key) !== reason) console.warn(`[Moderation] ${key}: could not handle the complaints: ${reason}`);
  problems.set(key, reason);
}

/** Unique ID per database id. One unknown id fails the whole command (measured: 512), so then each is asked on its own. */
async function uidsOf(client: WebQueryClient, sid: number, cldbids: string[]): Promise<Map<string, string>> {
  const uids = new Map<string, string>();
  const ask = async (ids: string[]) => {
    for (const r of await client.executeJsonBody(sid, 'clientgetnamefromdbid', { cldbid: ids })) uids.set(String(r.cldbid), String(r.cluid));
  };
  if (cldbids.length === 0) return uids;
  try {
    await ask(cldbids);
  } catch (err) {
    if (!(err instanceof TSApiError) || err.code !== 512) throw err;
    for (const id of cldbids) await ask([id]).catch((e) => { if (!(e instanceof TSApiError) || e.code !== 512) throw e; });
  }
  return uids;
}

async function sync(prisma: PrismaClient, client: WebQueryClient, vs: VsRef): Promise<void> {
  const { serverConfigId, sid } = vs;
  const { complaints } = await getModerationSettings(prisma, vs);
  // Switched off, only the memory of deleted cases still has to go once TeamSpeak has dropped their complaints.
  if (!complaints && await prisma.moderationDroppedComplaint.count({ where: { serverConfigId, sid } }) === 0) return;
  const answer = await client.execute(sid, 'complainlist');
  const rows: Complaint[] = Array.isArray(answer) ? answer : [];
  const keys = rows.map((c) => keyOf(vs, c));
  // Those TeamSpeak has dropped need no memory any more.
  await prisma.moderationDroppedComplaint.deleteMany({ where: { serverConfigId, sid, externalKey: { notIn: keys } } });
  if (!complaints || rows.length === 0) return;
  const [reports, dropped] = await Promise.all([
    prisma.moderationReport.findMany({ where: { externalKey: { in: keys } }, select: { externalKey: true, case: { select: { status: true } } } }),
    prisma.moderationDroppedComplaint.findMany({ where: { serverConfigId, sid } }),
  ]);
  const statusOf = new Map([...reports.map((r) => [r.externalKey!, r.case.status] as const), ...dropped.map((d) => [d.externalKey, 'done'] as const)]);
  const fresh: Complaint[] = [];
  let failed: unknown = null;
  for (const c of rows) {
    const status = statusOf.get(keyOf(vs, c));
    // A complaint about oneself is no report; TeamSpeak allows it.
    if (status === undefined && c.tcldbid !== c.fcldbid) fresh.push(c);
    if (status !== 'done') continue;
    try {
      await client.execute(sid, 'complaindel', { tcldbid: c.tcldbid, fcldbid: c.fcldbid });
    } catch (err) {
      if (!(err instanceof TSApiError) || err.code !== 512) failed = err; // 512: gone already
    }
  }
  const uids = await uidsOf(client, sid, [...new Set(fresh.flatMap((c) => [c.tcldbid, c.fcldbid]))]);
  for (const c of fresh) {
    const uid = uids.get(c.tcldbid);
    if (!uid) continue; // the profile was deleted a moment ago; TeamSpeak drops the complaint with it
    await createReportCase(prisma, {
      ...vs, source: 'complaint', target: { uid, nickname: c.tname }, reporter: { uid: uids.get(c.fcldbid) ?? null, name: c.fname },
      text: c.message.trim() || '–', reportedAt: new Date(Number(c.timestamp) * 1000), externalKey: keyOf(vs, c),
    });
  }
  if (failed) throw failed;
}

const queue = new Map<string, Promise<void>>();

/**
 * Takes new complaints in, and those of a done or deleted case off TeamSpeak. One at a time per virtual server: the
 * job's pass and a moderator who closes a case can meet. Never throws; what went wrong is in complaintsProblem().
 */
export function syncComplaints(prisma: PrismaClient, client: WebQueryClient, vs: VsRef): Promise<void> {
  const key = vsKey(vs);
  const run = (queue.get(key) ?? Promise.resolve())
    .then(() => sync(prisma, client, vs))
    .then(() => note(vs, null), (err) => note(vs, err));
  queue.set(key, run);
  void run.finally(() => { if (queue.get(key) === run) queue.delete(key); });
  return run;
}

/** Before cases are deleted: their complaints must not open them again. */
export async function dropComplaints(prisma: Pick<PrismaClient, 'moderationReport' | 'moderationDroppedComplaint'>, vs: VsRef, where: { id?: number; clientUid?: string }): Promise<void> {
  const rows = await prisma.moderationReport.findMany({ where: { externalKey: { not: null }, case: { ...vs, ...where } }, select: { externalKey: true } });
  for (const { externalKey } of rows) {
    await prisma.moderationDroppedComplaint.upsert({ where: { externalKey: externalKey! }, create: { ...vs, externalKey: externalKey! }, update: {} });
  }
}
