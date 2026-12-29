import {
  MODERATION_LIMITS,
  MODERATION_SETTINGS_DEFAULTS,
  type ModerationActionEntry,
  type ModerationAssignee,
  type ModerationCaseDetail,
  type ModerationCaseSummary,
  type ModerationClientProfile,
  type ModerationFile,
  type ModerationKnownClient,
  type ModerationNoteEntry,
  type ModerationPunishmentGroup,
  type ModerationReportSource,
  type ModerationSettings,
  type ModerationWarningEntry,
} from '@ts6/common';
import type { ModerationAction, ModerationCase, ModerationNote, ModerationWarning, PrismaClient } from '../generated/prisma/client.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { AppError, TSApiError } from '../middleware/error-handler.js';
import { decisionsOf, suggestionFor } from './moderation-escalation.js';
import { parseNotice } from './moderation-notices.js';
import { groupBlocked, readServerGroupFacts } from './portal-groups.js';
import { profileIsProtected } from './protected-groups.js';
import { mayRole } from './role-table.js';
import { toTempGroupEntry } from './temporary-groups.js';
import { WITH_AVATAR_VERSION, withAvatars } from './user-avatar.js';
import { grantCovers } from './vs-access.js';

// Moderation cases and the file per client (#703). Everything hangs on the client's unique ID and the virtual server.

export interface VsRef { serverConfigId: number; sid: number }

/** The kicks and bans a file shows; `kicksAndBansTotal` says how many there are. */
const FILE_ACTIONS_MAX = 300;
/** Moves have a limit of their own: a flow can move a client many times a day. */
const FILE_MOVES_MAX = 100;
/** The clients a search answers with. */
const KNOWN_CLIENTS_MAX = 20;

// --- Settings -------------------------------------------------------------------

export async function getModerationSettings(prisma: PrismaClient, vs: VsRef): Promise<ModerationSettings> {
  const row = await prisma.moderationSettings.findUnique({ where: { serverConfigId_sid: { serverConfigId: vs.serverConfigId, sid: vs.sid } } });
  try {
    return { ...MODERATION_SETTINGS_DEFAULTS, ...JSON.parse(row?.settings ?? '{}') };
  } catch {
    return MODERATION_SETTINGS_DEFAULTS;
  }
}

export async function setModerationSettings(prisma: PrismaClient, vs: VsRef, settings: ModerationSettings): Promise<void> {
  const { serverConfigId, sid } = vs;
  const json = JSON.stringify(settings);
  await prisma.moderationSettings.upsert({
    where: { serverConfigId_sid: { serverConfigId, sid } }, create: { serverConfigId, sid, settings: json }, update: { settings: json },
  });
}

/**
 * The punishment groups that can be given right now. A group that became the default one or a protected one after
 * an admin named it is left out, as one deleted in TeamSpeak: nobody gets an admin group through a case.
 */
export async function listPunishmentGroups(prisma: PrismaClient, client: WebQueryClient, vs: VsRef): Promise<ModerationPunishmentGroup[]> {
  const { punishmentGroupIds } = await getModerationSettings(prisma, vs);
  if (punishmentGroupIds.length === 0) return [];
  const facts = await readServerGroupFacts(prisma, client, vs.serverConfigId, vs.sid);
  return punishmentGroupIds.filter((id) => groupBlocked(facts, id) === null).map((id) => ({ sgid: id, name: facts.regular.get(id)! }));
}

// --- The client in TeamSpeak ------------------------------------------------------

/** The client database entry of a unique ID, or null when this virtual server has none (measured on TS6: 512, or no row). */
export async function profileOf(client: WebQueryClient, sid: number, uid: string): Promise<Omit<ModerationClientProfile, 'online'> | null> {
  try {
    const found = await client.execute(sid, 'clientgetdbidfromuid', { cluid: uid });
    const cldbid = Number(found?.[0]?.cldbid);
    if (!cldbid) return null;
    const [info] = await client.execute(sid, 'clientdbinfo', { cldbid });
    const last = Number(info?.client_lastconnected);
    return { cldbid, nickname: String(info?.client_nickname ?? ''), lastConnected: last > 0 ? new Date(last * 1000).toISOString() : null };
  } catch (err) {
    if (err instanceof TSApiError && (err.code === 512 || err.code === 1281)) return null;
    throw err;
  }
}

export async function profileOrRefuse(client: WebQueryClient, sid: number, uid: string) {
  const profile = await profileOf(client, sid, uid);
  if (!profile) throw new AppError(404, 'This virtual server has no client with this unique ID', undefined, 'CLIENT_NOT_FOUND');
  return profile;
}

// --- What the interface gets --------------------------------------------------------

const iso = (d: Date | null): string | null => d?.toISOString() ?? null;

type CaseRow = ModerationCase & { _count: { reports: number; warnings: number; notes: number } };
export const WITH_COUNTS = { _count: { select: { reports: true, warnings: true, notes: true } } } as const;

export async function toCaseSummaries(prisma: PrismaClient, rows: CaseRow[]): Promise<ModerationCaseSummary[]> {
  return (await withAvatars(prisma, rows, (r) => ({ id: r.assigneeUserId }))).map((r) => ({
    id: r.id, clientUid: r.clientUid, clientNickname: r.clientNickname, title: r.title,
    source: r.source as ModerationCaseSummary['source'], status: r.status as ModerationCaseSummary['status'],
    assigneeUserId: r.assigneeUserId, assignee: r.assignee,
    createdAt: r.createdAt.toISOString(), createdBy: r.createdBy, updatedAt: r.updatedAt.toISOString(),
    closedAt: iso(r.closedAt), closedBy: r.closedBy, closingNote: r.closingNote, counts: r._count,
    ...(r.userAvatar && { userAvatar: r.userAvatar }),
  }));
}

export async function toWarnings(prisma: PrismaClient, rows: ModerationWarning[]): Promise<ModerationWarningEntry[]> {
  return (await withAvatars(prisma, rows, (r) => ({ id: r.createdByUserId }))).map((r) => ({
    id: r.id, caseId: r.caseId, reason: r.reason, createdAt: r.createdAt.toISOString(), createdBy: r.createdBy,
    expiresAt: iso(r.expiresAt), liftedAt: iso(r.liftedAt), liftedBy: r.liftedBy, liftReason: r.liftReason, notice: parseNotice(r.notice),
    ...(r.userAvatar && { userAvatar: r.userAvatar }),
  }));
}

export async function toNotes(prisma: PrismaClient, rows: ModerationNote[]): Promise<ModerationNoteEntry[]> {
  return (await withAvatars(prisma, rows, (r) => ({ id: r.createdByUserId }))).map((r) => ({
    id: r.id, caseId: r.caseId, text: r.text, createdAt: r.createdAt.toISOString(), createdBy: r.createdBy,
    ...(r.userAvatar && { userAvatar: r.userAvatar }),
  }));
}

async function toActions(prisma: PrismaClient, rows: ModerationAction[]): Promise<ModerationActionEntry[]> {
  return (await withAvatars(prisma, rows, (r) => ({ id: r.actorUserId }))).map((r) => ({
    id: r.id, caseId: r.caseId, kind: r.kind as ModerationActionEntry['kind'], source: r.source as ModerationActionEntry['source'], actor: r.actor,
    createdAt: r.createdAt.toISOString(), clientNickname: r.clientNickname, reason: r.reason, channelId: r.channelId,
    durationSeconds: r.durationSeconds, liftedAt: iso(r.liftedAt), liftedBy: r.liftedBy,
    ...(r.userAvatar && { userAvatar: r.userAvatar }),
  }));
}

const newestFirst = { orderBy: { id: 'desc' } } as const;

export async function readCase(prisma: PrismaClient, vs: VsRef, id: number): Promise<ModerationCaseDetail> {
  const row = await prisma.moderationCase.findFirst({
    where: { id, serverConfigId: vs.serverConfigId, sid: vs.sid },
    include: { ...WITH_COUNTS, reports: newestFirst, warnings: newestFirst, notes: newestFirst, actions: newestFirst, punishments: newestFirst },
  });
  if (!row) throw new AppError(404, 'Case not found', undefined, 'CASE_NOT_FOUND');
  const [[summary], warnings, notes, actions] = await Promise.all([
    toCaseSummaries(prisma, [row]), toWarnings(prisma, row.warnings), toNotes(prisma, row.notes), toActions(prisma, row.actions),
  ]);
  return {
    ...summary, warnings, notes, actions,
    reports: row.reports.map((r) => ({
      id: r.id, source: r.source as ModerationReportSource, reporterUid: r.reporterUid, reporterName: r.reporterName, text: r.text, reportedAt: r.reportedAt.toISOString(),
    })),
    punishments: row.punishments.map(toTempGroupEntry),
  };
}

export async function readFile(prisma: PrismaClient, vs: VsRef, uid: string, client: WebQueryClient | null): Promise<ModerationFile> {
  const { serverConfigId, sid } = vs;
  const where = { serverConfigId, sid, clientUid: uid };
  const [cases, warnings, notes, sanctions, moves, kicksAndBansTotal, movesTotal, groups, decisions] = await Promise.all([
    prisma.moderationCase.findMany({ where, include: WITH_COUNTS, ...newestFirst }),
    prisma.moderationWarning.findMany({ where, ...newestFirst }),
    prisma.moderationNote.findMany({ where, ...newestFirst }),
    prisma.moderationAction.findMany({ where: { ...where, kind: { not: 'move' } }, ...newestFirst, take: FILE_ACTIONS_MAX }),
    prisma.moderationAction.findMany({ where: { ...where, kind: 'move' }, ...newestFirst, take: FILE_MOVES_MAX }),
    prisma.moderationAction.count({ where: { ...where, kind: { not: 'move' } } }),
    prisma.moderationAction.count({ where: { ...where, kind: 'move' } }),
    prisma.temporaryServerGroup.findMany({ where, ...newestFirst }),
    decisionsOf(prisma, vs, uid),
  ]);
  const actions = [...sanctions, ...moves].sort((a, b) => b.id - a.id);
  // The manager's own records are shown whatever TeamSpeak says.
  let live: Pick<ModerationFile, 'profile' | 'profileMissing' | 'protected'> = { profile: null, profileMissing: 'unreachable', protected: false };
  if (client) {
    try {
      const profile = await profileOf(client, sid, uid);
      if (!profile) live = { profile: null, profileMissing: 'unknown', protected: false };
      else {
        const [list, isProtected] = await Promise.all([
          client.execute(sid, 'clientlist', { '-uid': '' }) as Promise<Array<Record<string, unknown>>>,
          profileIsProtected(prisma, client, serverConfigId, sid, profile.cldbid),
        ]);
        live = { profile: { ...profile, online: Array.isArray(list) && list.some((c) => c.client_unique_identifier === uid) }, protected: isProtected };
      }
    } catch (err: any) {
      console.warn(`[Moderation] ${serverConfigId}/${sid}: could not read the client of a file: ${err?.message ?? err}`);
    }
  }
  // The newest record that has a name: a ban by unique ID on the Bans page is kept without one.
  const named = [...cases, ...actions, ...notes].filter((r) => r.clientNickname).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? groups.find((g) => g.clientNickname);
  return {
    uid, ...live, lastKnownNickname: named?.clientNickname ?? '',
    cases: await toCaseSummaries(prisma, cases), warnings: await toWarnings(prisma, warnings), notes: await toNotes(prisma, notes),
    actions: await toActions(prisma, actions), kicksAndBansTotal, movesTotal, temporaryGroups: groups.map(toTempGroupEntry),
    suggestion: await suggestionFor(prisma, vs, uid, warnings), decisions,
  };
}

/** Upper and lower case count the same, umlauts included: SQLite's LIKE knows that for ASCII only, and takes _ and % as wildcards. */
export const holdsText = (value: string, q: string) => value.toLowerCase().includes(q.toLowerCase());

/** Clients with anything in their file who had a name that holds `q` (or whose unique ID it is), the newest record first. */
export async function findKnownClients(prisma: PrismaClient, vs: VsRef, q: string): Promise<ModerationKnownClient[]> {
  const where = { serverConfigId: vs.serverConfigId, sid: vs.sid };
  const names = ['clientUid', 'clientNickname'] as const;
  const [groups, ...others] = await Promise.all([
    prisma.temporaryServerGroup.groupBy({ by: [...names], where, _max: { grantedAt: true } }),
    prisma.moderationCase.groupBy({ by: [...names], where, _max: { createdAt: true } }),
    prisma.moderationAction.groupBy({ by: [...names], where, _max: { createdAt: true } }),
    prisma.moderationNote.groupBy({ by: [...names], where, _max: { createdAt: true } }),
  ]);
  const rows = [
    ...groups.map((r) => ({ uid: r.clientUid, nickname: r.clientNickname, at: r._max.grantedAt! })),
    ...others.flat().map((r) => ({ uid: r.clientUid, nickname: r.clientNickname, at: r._max.createdAt! })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime());
  const hit = (r: { uid: string; nickname: string }) => !q || r.uid === q || holdsText(r.nickname, q);
  const matches = new Set(rows.filter(hit).map((r) => r.uid));
  const found = new Map<string, ModerationKnownClient>();
  for (const r of rows) {
    if (!matches.has(r.uid)) continue;
    const known = found.get(r.uid) ?? { uid: r.uid, nickname: '', lastAt: r.at.toISOString() };
    // The newest name the search found, not one the client took later.
    if (hit(r)) known.nickname ||= r.nickname;
    found.set(r.uid, known);
  }
  return [...found.values()].slice(0, KNOWN_CLIENTS_MAX);
}

// --- Cases ------------------------------------------------------------------------

type Tx = Pick<PrismaClient, 'moderationCase'>;

/** The client's open case; with several, the newest. */
export function openCaseOf(db: Tx, vs: VsRef, uid: string) {
  return db.moderationCase.findFirst({ where: { serverConfigId: vs.serverConfigId, sid: vs.sid, clientUid: uid, status: 'open' }, orderBy: { id: 'desc' } });
}

/** One line, cut to what a title holds. */
export function caseTitle(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > MODERATION_LIMITS.titleMax ? `${line.slice(0, MODERATION_LIMITS.titleMax - 1)}…` : line;
}

export interface NewReport extends VsRef {
  source: ModerationReportSource;
  target: { uid: string; nickname: string };
  reporter: { uid: string | null; name: string };
  text: string;
  reportedAt?: Date;
  /** Names the report for good: taken in once, however often it is handed over. */
  externalKey?: string;
}

/**
 * Takes a report about a client in: into its open case, or as a new one. The way in for reports from outside the
 * page - TeamSpeak's complaints and the self-service portal; the caller has checked who reports and may say so.
 * `created` is false when nothing was added: the report is known (externalKey), or the same reporter has already
 * reported this client in the case that is still open.
 */
export async function createReportCase(prisma: PrismaClient, report: NewReport): Promise<{ caseId: number; created: boolean }> {
  const { serverConfigId, sid, source, target, reporter, externalKey } = report;
  const text = report.text.trim().slice(0, MODERATION_LIMITS.reportMax);
  if (!text) throw new AppError(400, 'A report needs a reason');
  if (reporter.uid !== null && reporter.uid === target.uid) throw new AppError(400, 'Nobody can report themselves', undefined, 'SELF_REPORT');
  return prisma.$transaction(async (tx) => {
    if (externalKey) {
      const known = await tx.moderationReport.findUnique({ where: { externalKey } });
      if (known) return { caseId: known.caseId, created: false };
    }
    const open = await openCaseOf(tx, { serverConfigId, sid }, target.uid);
    if (open && !externalKey && reporter.uid !== null && await tx.moderationReport.findFirst({ where: { caseId: open.id, reporterUid: reporter.uid } })) {
      return { caseId: open.id, created: false };
    }
    const reports = { create: { source, reporterUid: reporter.uid, reporterName: reporter.name, targetName: target.nickname, text, reportedAt: report.reportedAt, externalKey } };
    const row = open
      ? await tx.moderationCase.update({ where: { id: open.id }, data: { reports, updatedAt: new Date() } })
      : await tx.moderationCase.create({
        data: { serverConfigId, sid, clientUid: target.uid, clientNickname: target.nickname, title: caseTitle(text), source, createdBy: reporter.name, reports },
      });
    return { caseId: row.id, created: true };
  });
}

/** Who a case can be given to: the enabled users that may write in the moderation of this virtual server. */
export async function listAssignees(prisma: PrismaClient, vs: VsRef): Promise<ModerationAssignee[]> {
  const users = await prisma.user.findMany({
    where: { enabled: true },
    select: {
      id: true, username: true, displayName: true, role: true, ...WITH_AVATAR_VERSION,
      serverAccess: { where: { serverConfigId: vs.serverConfigId }, select: { allVirtualServers: true, virtualServers: { select: { sid: true } } } },
    },
    orderBy: { username: 'asc' },
  });
  return users
    .filter((u) => u.role === 'admin' || (mayRole(u.role, 'moderation.view') && mayRole(u.role, 'moderation.manage')
      && grantCovers(u.serverAccess[0] ? { all: u.serverAccess[0].allVirtualServers, sids: new Set(u.serverAccess[0].virtualServers.map((v) => v.sid)) } : null, vs.sid)))
    .map((u) => ({ id: u.id, username: u.username, displayName: u.displayName, ...(u.avatar && { userAvatar: { userId: u.id, version: u.avatar.updatedAt.getTime() } }) }));
}
