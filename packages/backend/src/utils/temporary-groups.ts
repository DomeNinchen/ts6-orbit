import type { PrismaClient, TemporaryServerGroup } from '../generated/prisma/client.js';
import {
  TEMP_GROUP_NOTES,
  TEMP_GROUP_OPEN_STATES,
  TEMP_GROUP_RETENTION_DEFAULT_DAYS,
  TEMP_GROUP_RETENTION_MAX_DAYS,
  TEMP_GROUP_RETENTION_MIN_DAYS,
  isOpenTempGroupState,
  tempGroupRetryDelayMs,
  type TempGroupState,
  type TempGroupVia,
  type TemporaryGroupEntry,
} from '@ts6/common';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { answerLost } from '../bot-engine/retry.js';
import { AppError, ConnectionUnavailableError, TSApiError } from '../middleware/error-handler.js';
import { recordChange } from './change-log.js';
import { getChangeLogSettings } from './change-log-settings.js';
import { getNoticeSettings, noticeWanted, parseNoticeRecord, processTempGroupNotices } from './temporary-group-notices.js';

// Temporary server group memberships (R13). TeamSpeak has no expiry for a membership, so the
// deadline lives in TemporaryServerGroup and a job takes the group away once it has passed.

const DAY_MS = 24 * 60 * 60 * 1000;

export function toTempGroupEntry(row: TemporaryServerGroup): TemporaryGroupEntry {
  return {
    id: row.id,
    serverConfigId: row.serverConfigId,
    sid: row.sid,
    sgid: row.sgid,
    cldbid: row.cldbid,
    clientUid: row.clientUid,
    clientNickname: row.clientNickname,
    expiresAt: row.expiresAt.toISOString(),
    grantedAt: row.grantedAt.toISOString(),
    grantedBy: row.grantedBy,
    via: row.via as TempGroupVia,
    wasMember: row.wasMember,
    state: row.state as TempGroupState,
    error: row.error,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    lastNotice: parseNoticeRecord(row.lastNotice),
    pendingNotice: row.pendingNotice as TemporaryGroupEntry['pendingNotice'],
    caseId: row.caseId,
  };
}

const NOT_ASSIGNABLE = 'Clients cannot be put into this group (a default, query or template group, or it no longer exists)';
const ALREADY_MEMBER = 'The client is already a permanent member of this group. Set a deadline on that membership instead, it then ends with it.';

export interface TempGroupGrant {
  serverConfigId: number;
  sid: number;
  sgid: number;
  cldbid: number;
  expiresAt: Date;
  grantedByUserId: number | null;
  grantedBy: string;
  /** Lets a client that is in the group already keep it until the deadline, instead of refusing. */
  setDeadline?: boolean;
  /** The moderation case this is a punishment of (#703). */
  caseId?: number;
}

/**
 * Puts the client into the group the row is the deadline of; when TeamSpeak refuses, the row goes and the error is thrown.
 * After a lost answer TeamSpeak is asked; when it cannot say either, the row stays: its removal ends the membership, or finds none.
 */
export async function addMembership(prisma: PrismaClient, client: WebQueryClient, row: Pick<TemporaryServerGroup, 'id' | 'sid' | 'sgid' | 'cldbid'>): Promise<void> {
  const { sid, sgid, cldbid } = row;
  try {
    await client.execute(sid, 'servergroupaddclient', { sgid, cldbid });
  } catch (err) {
    if (answerLost(err)) {
      const groups: Array<{ sgid: string }> | null = await client.execute(sid, 'servergroupsbyclientid', { cldbid }).catch(() => null);
      if (groups?.some((g) => Number(g.sgid) === sgid)) return;
      if (!groups) throw new AppError(502, 'TeamSpeak did not answer, so it is not known whether the client is in the group. The deadline is kept and ends the membership', undefined, 'TEMP_GROUP_UNCONFIRMED');
    }
    await prisma.temporaryServerGroup.delete({ where: { id: row.id } });
    throw err;
  }
}

/** Gives the group until `expiresAt`. */
export async function grantTemporaryGroup(prisma: PrismaClient, client: WebQueryClient, grant: TempGroupGrant): Promise<TemporaryServerGroup> {
  const { setDeadline, ...data } = grant;
  const { serverConfigId, sid, sgid, cldbid } = grant;
  const existing = await prisma.temporaryServerGroup.findFirst({ where: { serverConfigId, sid, sgid, cldbid, state: { in: [...TEMP_GROUP_OPEN_STATES] } } });
  if (existing) throw new AppError(409, 'This client already has a deadline for this group; change that one instead', undefined, 'TEMP_GROUP_EXISTS');

  // Only a regular group that is not the default one can hold members. Checked first: servergroupsbyclientid
  // lists the default group for every client without a group, which would read as "already a member".
  const [serverInfo] = await client.execute(sid, 'serverinfo');
  const target = (await client.execute(sid, 'servergrouplist') as Array<{ sgid: string; type: string }>).find((g) => Number(g.sgid) === sgid);
  if (!target || Number(target.type) !== 1 || Number(serverInfo?.virtualserver_default_server_group) === sgid) {
    throw new AppError(400, NOT_ASSIGNABLE, undefined, 'GROUP_NOT_ASSIGNABLE');
  }
  let info: any;
  try {
    [info] = await client.execute(sid, 'clientdbinfo', { cldbid });
  } catch (err) {
    if (err instanceof TSApiError && err.code === 512) throw new AppError(404, 'No client with this database id', undefined, 'CLIENT_NOT_FOUND');
    throw err;
  }
  const groups: Array<{ sgid: string }> = await client.execute(sid, 'servergroupsbyclientid', { cldbid });
  const isMember = groups.some((g) => Number(g.sgid) === sgid);
  if (isMember && !setDeadline) throw new AppError(409, ALREADY_MEMBER, undefined, 'ALREADY_MEMBER');

  // The row comes first: a crash right after it leaves a row whose removal finds nothing to remove,
  // never a membership nobody remembers to end.
  const row = await prisma.temporaryServerGroup.create({
    data: {
      ...data, clientUid: String(info.client_unique_identifier), clientNickname: String(info.client_nickname ?? ''),
      nextAttemptAt: grant.expiresAt, via: 'main', wasMember: isMember,
    },
  });
  if (isMember) return row;
  try {
    await addMembership(prisma, client, row);
  } catch (err) {
    // 2561: someone added the client between the check and the add - the same as a member.
    if (err instanceof TSApiError && err.code === 2561) throw new AppError(409, ALREADY_MEMBER, undefined, 'ALREADY_MEMBER');
    // Measured: 2564 for the default group and the query groups, 2560 for a template or deleted group
    // (here only if the group changed since the check above).
    if (err instanceof TSApiError && (err.code === 2564 || err.code === 2560)) throw new AppError(400, NOT_ASSIGNABLE, undefined, 'GROUP_NOT_ASSIGNABLE');
    throw err;
  }
  return row;
}

/** Moves the deadline of a membership that is still open; false when it has ended meanwhile. */
export async function moveDeadline(prisma: PrismaClient, id: number, expiresAt: Date): Promise<boolean> {
  const { count } = await prisma.temporaryServerGroup.updateMany({
    where: { id, state: { in: [...TEMP_GROUP_OPEN_STATES] } },
    // A new deadline starts the warnings over; one still waiting for the client was about the old one.
    data: { expiresAt, nextAttemptAt: expiresAt, state: 'active', error: null, attempts: 0, deadlineSetAt: new Date(), warnedBeforeMin: null, pendingNotice: null },
  });
  return count > 0;
}

/** The rows the job has to work on at `now`; isTempGroupDue is the same rule for one row. */
export function dueTempGroupsWhere(now: Date) {
  return { state: { in: [...TEMP_GROUP_OPEN_STATES] }, nextAttemptAt: { lte: now } };
}

export function isTempGroupDue(row: Pick<TemporaryServerGroup, 'state' | 'nextAttemptAt'>, now: Date): boolean {
  return isOpenTempGroupState(row.state) && row.nextAttemptAt !== null && row.nextAttemptAt <= now;
}

export interface RevokeResult {
  state: Extract<TempGroupState, 'revoked' | 'already-removed' | 'waiting' | 'error'>;
  /** Why it failed, or how it ended when there was nothing to take away. */
  message: string | null;
}

/**
 * What a failed removal means. The codes were measured on TeamSpeak 6.0.0-beta13.1:
 * servergroupdelclient answers 2563 for a client that is not (or no longer) in the group and for a
 * database entry that is gone, 2560 for a group that no longer exists; clientdbinfo answers 512 for a
 * database entry that is gone. Each of those means the membership is already over.
 */
export function classifyRevokeError(err: unknown): RevokeResult {
  const N = TEMP_GROUP_NOTES;
  if (err instanceof ConnectionUnavailableError) return { state: 'waiting', message: N.connectionInactive };
  if (err instanceof TSApiError) {
    if (err.code === -1) return { state: 'waiting', message: `${N.unreachable}: ${err.message}` };
    if (err.code === 2563) return { state: 'already-removed', message: N.notMember };
    if (err.code === 2560) return { state: 'already-removed', message: N.groupGone };
    if (err.code === 512) return { state: 'already-removed', message: N.clientGone };
    if (err.code === 2568) return { state: 'error', message: `${N.noPower}: ${err.failedPermission ?? 'i_group_member_remove_power'}` };
    return { state: 'error', message: `${N.teamspeakError}: ${err.code} ${err.message}` };
  }
  return { state: 'error', message: err instanceof Error ? err.message : String(err) };
}

/** Takes the group away in TeamSpeak - after checking the database entry still belongs to the same identity. */
export async function removeMembership(pool: ConnectionPool, row: TemporaryServerGroup): Promise<RevokeResult> {
  try {
    // The connection that gave the group takes it away; it had the power then. getBotClient falls back
    // to the main connection when the bot identity was removed in between.
    const client = row.via === 'bot' ? pool.getBotClient(row.serverConfigId) : pool.getClient(row.serverConfigId);
    const [info] = await client.execute(row.sid, 'clientdbinfo', { cldbid: row.cldbid });
    if (info?.client_unique_identifier !== row.clientUid) {
      return { state: 'already-removed', message: TEMP_GROUP_NOTES.otherIdentity };
    }
    await client.execute(row.sid, 'servergroupdelclient', { sgid: row.sgid, cldbid: row.cldbid });
    return { state: 'revoked', message: null };
  } catch (err) {
    return classifyRevokeError(err);
  }
}

/** The row's new fields after an attempt: a failure stays open with a growing pause, anything else ends it. */
export function rowAfterAttempt(attemptsBefore: number, result: RevokeResult, now: Date) {
  const attempts = attemptsBefore + 1;
  return result.state === 'waiting' || result.state === 'error'
    ? { state: result.state, error: result.message, attempts, nextAttemptAt: new Date(now.getTime() + tempGroupRetryDelayMs(attempts)) }
    : { state: result.state, error: result.message, attempts, nextAttemptAt: null, endedAt: now };
}

/**
 * Writes the result of one attempt. An open row is only touched while it is still open, so an
 * extension or "make permanent" that came in meanwhile wins.
 * shortcut: a user action that lands between the TeamSpeak call and this write is overwritten in TeamSpeak (the group is already gone); the window is one round trip.
 */
export async function applyRevokeResult(prisma: PrismaClient, row: TemporaryServerGroup, result: RevokeResult, now = new Date()): Promise<TemporaryServerGroup | null> {
  const { count } = await prisma.temporaryServerGroup.updateMany({
    where: { id: row.id, state: { in: [...TEMP_GROUP_OPEN_STATES] } },
    data: rowAfterAttempt(row.attempts, result, now),
  });
  if (count === 0) return null;
  if (result.state !== row.state || result.message !== row.error) {
    console.log(`[TempGroups] #${row.id} sgid ${row.sgid} cldbid ${row.cldbid} on ${row.serverConfigId}/${row.sid}: ${result.state}${result.message ? ` (${result.message})` : ''}`);
  }
  return prisma.temporaryServerGroup.findUnique({ where: { id: row.id } });
}

/** The change-log row for a removal nobody clicked: the job's own, like the scheduled backup's. */
async function logAutomaticRemoval(prisma: PrismaClient, row: TemporaryServerGroup, startedAt: number): Promise<void> {
  try {
    if (!(await getChangeLogSettings(prisma)).enabled) return;
  } catch {
    return;
  }
  recordChange(prisma, {
    createdAt: new Date(startedAt), userId: null, username: 'system', role: 'system', ip: null,
    method: 'DELETE', area: 'temporary-groups', routePattern: '/servers/:configId/vs/:sid/temporary-groups/:id (expired)',
    serverConfigId: row.serverConfigId, virtualServerId: row.sid, targetId: String(row.id),
    body: JSON.stringify({ sgid: row.sgid, cldbid: row.cldbid, client: row.clientNickname, expiresAt: row.expiresAt.toISOString() }),
    status: 'ok', httpStatus: 200, errorMessage: null, durationMs: Date.now() - startedAt, loggedToTeamSpeak: false, changes: null,
  });
}

/** One pass over everything that is due, one row after the other (TeamSpeak counts every command against its flood limit). */
export async function processDueTempGroups(prisma: PrismaClient, pool: ConnectionPool, now = new Date()): Promise<number> {
  const rows = await prisma.temporaryServerGroup.findMany({ where: dueTempGroupsWhere(now), orderBy: { nextAttemptAt: 'asc' }, take: 100 });
  for (const row of rows) {
    const startedAt = Date.now();
    const result = await removeMembership(pool, row);
    const updated = await applyRevokeResult(prisma, row, result);
    if (updated && result.state === 'revoked') {
      await logAutomaticRemoval(prisma, row, startedAt);
      // The notice pass right after this one tells the client (or waits until it is online).
      if (noticeWanted(await getNoticeSettings(prisma, row.serverConfigId, row.sid), 'expired')) {
        await prisma.temporaryServerGroup.update({ where: { id: row.id }, data: { pendingNotice: 'expired' } });
      }
    }
  }
  return rows.length;
}

// --- Retention ----------------------------------------------------------------

const KEY_RETENTION = 'temporary_groups_retention_days';

export function isValidTempGroupRetention(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= TEMP_GROUP_RETENTION_MIN_DAYS && value <= TEMP_GROUP_RETENTION_MAX_DAYS;
}

export async function getTempGroupRetentionDays(prisma: PrismaClient): Promise<number> {
  const row = await prisma.appSetting.findUnique({ where: { key: KEY_RETENTION } });
  const value = row ? Number(row.value) : Number.NaN;
  return isValidTempGroupRetention(value) ? value : TEMP_GROUP_RETENTION_DEFAULT_DAYS;
}

export async function setTempGroupRetentionDays(prisma: PrismaClient, days: number): Promise<void> {
  await prisma.appSetting.upsert({ where: { key: KEY_RETENTION }, create: { key: KEY_RETENTION, value: String(days) }, update: { value: String(days) } });
}

/** Removes ended rows older than the retention; open ones and the punishments of a moderation case are never touched. */
export async function pruneTempGroups(prisma: PrismaClient, now = Date.now()): Promise<number> {
  const cutoff = new Date(now - (await getTempGroupRetentionDays(prisma)) * DAY_MS);
  const { count } = await prisma.temporaryServerGroup.deleteMany({ where: { caseId: null, state: { notIn: [...TEMP_GROUP_OPEN_STATES] }, endedAt: { lt: cutoff } } });
  if (count > 0) console.log(`[TempGroups] Pruned ${count} ended entr${count === 1 ? 'y' : 'ies'}`);
  return count;
}

// --- The job ------------------------------------------------------------------

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Starts the removal job: one pass right away, then every 30 s (TEMP_GROUP_TICK_MS, meant for tests).
 *
 * Unlike a waiting flow Delay (flow-runner.ts MAX_RESUME_LATE_MS, which drops a resume that is too
 * late after a restart), an overdue removal is never dropped: the first pass after a start catches up
 * on everything that expired while the backend was down. Too late is still better than never here.
 */
export function startTemporaryGroupJob(prisma: PrismaClient, pool: ConnectionPool): { stop(): Promise<void> } {
  const tickMs = Number(process.env.TEMP_GROUP_TICK_MS) > 0 ? Number(process.env.TEMP_GROUP_TICK_MS) : 30_000;
  let running: Promise<unknown> | null = null;
  const tick = () => {
    if (running) return;
    running = processDueTempGroups(prisma, pool)
      .then(() => processTempGroupNotices(prisma, pool))
      .catch((err) => console.warn(`[TempGroups] Pass failed: ${err.message}`))
      .finally(() => { running = null; });
  };
  const prune = () => void pruneTempGroups(prisma).catch((err) => console.warn(`[TempGroups] Pruning failed: ${err.message}`));
  tick();
  prune();
  const timer = setInterval(tick, tickMs);
  const pruneTimer = setInterval(prune, PRUNE_INTERVAL_MS);
  timer.unref?.();
  pruneTimer.unref?.();
  return {
    async stop() {
      clearInterval(timer);
      clearInterval(pruneTimer);
      await running;
    },
  };
}
