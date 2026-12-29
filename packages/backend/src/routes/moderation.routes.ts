import { Router, Request, Response } from 'express';
import {
  MODERATION_LIMITS,
  MODERATION_SETTINGS_DEFAULTS,
  MODERATION_WARNING_MAX_MS,
  TEMP_GROUP_OPEN_STATES,
  moderationSettingsProblem,
  renderWarningNotice,
  tempGroupDurationProblem,
  type ModerationCaseList,
  type ModerationSettings,
  type ModerationSettingsView,
} from '@ts6/common';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../middleware/error-handler.js';
import { requirePermission, requireRole } from '../middleware/rbac.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { complaintsProblem, dropComplaints, syncComplaints } from '../utils/moderation-complaints.js';
import { applySuggestion, dismissSuggestion } from '../utils/moderation-escalation.js';
import { tellWarned } from '../utils/moderation-notices.js';
import {
  caseTitle, findKnownClients, getModerationSettings, holdsText, listAssignees, listPunishmentGroups, openCaseOf, profileOrRefuse, readCase, readFile, setModerationSettings, toCaseSummaries, toNotes, toWarnings, WITH_COUNTS,
} from '../utils/moderation.js';
import { isClientUid } from '../utils/moderation-history.js';
import { groupBlocked, readServerGroupFacts } from '../utils/portal-groups.js';
import { assertProfilesNotProtected, targetIds } from '../utils/protected-groups.js';
import { applyRevokeResult, grantTemporaryGroup, removeMembership, toTempGroupEntry } from '../utils/temporary-groups.js';

// Moderation (#703): cases, warnings, internal notes and the file per client. Reading needs moderation.view,
// writing moderation.manage; deleting anything and the settings are for admins.
export const moderationRoutes: Router = Router({ mergeParams: true });

/** The newest cases a list answers with; the search runs over all of them. */
const LIST_MAX = 500;
const L = MODERATION_LIMITS;
/** Whoever writes sees the case in the answer, so it takes the right to read as well. */
const MAY_WRITE = [requirePermission('moderation.view'), requirePermission('moderation.manage')] as const;

function scope(req: Request) {
  const vs = { serverConfigId: Number.parseInt(String(req.params.configId)), sid: Number.parseInt(String(req.params.sid)) };
  return {
    prisma: req.app.locals.prisma as PrismaClient,
    pool: req.app.locals.connectionPool as ConnectionPool,
    vs,
    by: { createdBy: req.user!.username, createdByUserId: req.user!.id },
  };
}

const idOf = (req: Request, param = 'id') => targetIds([req.params[param]], param)[0];

function text(value: unknown, name: string, max: number): string {
  const t = typeof value === 'string' ? value.trim() : '';
  if (!t) throw new AppError(400, `${name} is required`);
  if (t.length > max) throw new AppError(400, `${name} may have at most ${max} characters`);
  return t;
}
const optionalText = (value: unknown, name: string, max: number) => (value === undefined || value === null || value === '' ? null : text(value, name, max));

function uidOf(value: unknown): string {
  if (!isClientUid(value)) throw new AppError(400, 'uid must be a TeamSpeak unique ID');
  return value;
}

/** The case of this virtual server, or 404. */
async function ownCase(req: Request) {
  const { prisma, vs } = scope(req);
  const row = await prisma.moderationCase.findFirst({ where: { id: idOf(req), ...vs } });
  if (!row) throw new AppError(404, 'Case not found', undefined, 'CASE_NOT_FOUND');
  return row;
}

/** A done or deleted case takes its complaints off TeamSpeak right away; what fails is up to the job. */
function forgetComplaints(req: Request): void {
  const { prisma, pool, vs } = scope(req);
  const client = pool.tryGetClient(vs.serverConfigId);
  if (client) void syncComplaints(prisma, client, vs);
}

/** A case somebody worked on moves up in the list. */
const touch = (prisma: PrismaClient, id: number) => prisma.moderationCase.update({ where: { id }, data: { updatedAt: new Date() } });

async function assigneeFrom(req: Request): Promise<{ assigneeUserId: number | null; assignee: string | null }> {
  const id = req.body.assigneeUserId;
  if (id === null || id === undefined) return { assigneeUserId: null, assignee: null };
  const { prisma, vs } = scope(req);
  const user = (await listAssignees(prisma, vs)).find((u) => u.id === id);
  if (!user) throw new AppError(400, 'This user cannot take the case: the account is disabled, or lacks the moderation permission or the access to this virtual server', undefined, 'ASSIGNEE_NOT_ALLOWED');
  return { assigneeUserId: user.id, assignee: user.username };
}

// --- Settings ---------------------------------------------------------------------

moderationRoutes.get('/settings', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, pool, vs } = scope(req);
    const client = pool.tryGetClient(vs.serverConfigId);
    const facts = client && await readServerGroupFacts(prisma, client, vs.serverConfigId, vs.sid).catch(() => null);
    res.json({
      settings: await getModerationSettings(prisma, vs),
      groups: facts && [...facts.regular].map(([sgid, name]) => ({ sgid, name, blocked: groupBlocked(facts, sgid) as 'default' | 'protected' | null })),
    } satisfies ModerationSettingsView);
  } catch (err) { next(err); }
});

const SETTINGS = Object.keys(MODERATION_SETTINGS_DEFAULTS) as Array<keyof ModerationSettings>;

// Only what is sent changes: the page saves each part on its own.
moderationRoutes.put('/settings', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, vs } = scope(req);
    const sent = SETTINGS.filter((key) => req.body?.[key] !== undefined);
    if (sent.length === 0) throw new AppError(400, `Nothing to save; known are ${SETTINGS.join(', ')}`);
    const settings: ModerationSettings = { ...await getModerationSettings(prisma, vs), ...Object.fromEntries(sent.map((key) => [key, req.body[key]])) };
    if (Array.isArray(settings.punishmentGroupIds) && Array.isArray(settings.rules) && settings.rules.some((r) => r?.action === 'group' && !settings.punishmentGroupIds.includes(r.sgid!))) {
      throw new AppError(400, 'A rule gives a group that is not one of the punishment groups', undefined, 'RULE_GROUP_NOT_ALLOWED');
    }
    const problem = moderationSettingsProblem(settings);
    if (problem) throw new AppError(400, problem);
    await setModerationSettings(prisma, vs, settings);
    res.json({ settings });
  } catch (err) { next(err); }
});

/** What a warned client gets to read, for the preview while warning. */
moderationRoutes.get('/notice', ...MAY_WRITE, async (req: Request, res: Response, next) => {
  try {
    const { prisma, vs } = scope(req);
    res.json((await getModerationSettings(prisma, vs)).notice);
  } catch (err) { next(err); }
});

/** The punishment groups that can be given now, with their names. */
moderationRoutes.get('/punishment-groups', ...MAY_WRITE, async (req: Request, res: Response, next) => {
  try {
    const { prisma, pool, vs } = scope(req);
    res.json(await listPunishmentGroups(prisma, pool.getClient(vs.serverConfigId), vs));
  } catch (err) { next(err); }
});

moderationRoutes.get('/assignees', ...MAY_WRITE, async (req: Request, res: Response, next) => {
  try {
    const { prisma, vs } = scope(req);
    res.json(await listAssignees(prisma, vs));
  } catch (err) { next(err); }
});

// --- The file of a client ------------------------------------------------------------

// ?q= (part of a name, or a unique ID); empty: the newest ones. The way to a client who has already left.
moderationRoutes.get('/clients', requirePermission('moderation.view'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, vs } = scope(req);
    res.json(await findKnownClients(prisma, vs, typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) : ''));
  } catch (err) { next(err); }
});

moderationRoutes.get('/file', requirePermission('moderation.view'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, pool, vs } = scope(req);
    res.json(await readFile(prisma, vs, uidOf(req.query.uid), pool.tryGetClient(vs.serverConfigId)));
  } catch (err) { next(err); }
});

// Everything the manager wrote down about a client on this virtual server, the temporary groups that are over included;
// one still running keeps its deadline. The unique ID comes in the body, so that the change log names whose file it was.
moderationRoutes.delete('/file', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, vs } = scope(req);
    const where = { ...vs, clientUid: uidOf(req.body?.uid) };
    await dropComplaints(prisma, vs, { clientUid: where.clientUid });
    const [cases, warnings, notes, actions, temporaryGroups] = await prisma.$transaction([
      prisma.moderationCase.count({ where }),
      prisma.moderationWarning.deleteMany({ where }),
      prisma.moderationNote.deleteMany({ where }),
      prisma.moderationAction.deleteMany({ where }),
      prisma.temporaryServerGroup.deleteMany({ where: { ...where, state: { notIn: [...TEMP_GROUP_OPEN_STATES] } } }),
      prisma.moderationCase.deleteMany({ where }),
      prisma.moderationSuggestion.deleteMany({ where }),
    ]);
    forgetComplaints(req);
    res.json({ cases, warnings: warnings.count, notes: notes.count, actions: actions.count, temporaryGroups: temporaryGroups.count });
  } catch (err) { next(err); }
});

moderationRoutes.post('/notes', ...MAY_WRITE, async (req: Request, res: Response, next) => {
  try {
    const { prisma, pool, vs, by } = scope(req);
    const uid = uidOf(req.body?.uid);
    const note = text(req.body.text, 'text', L.noteMax);
    const { nickname } = await profileOrRefuse(pool.getClient(vs.serverConfigId), vs.sid, uid);
    const row = await prisma.moderationNote.create({ data: { ...vs, ...by, clientUid: uid, clientNickname: nickname, text: note } });
    res.status(201).json((await toNotes(prisma, [row]))[0]);
  } catch (err) { next(err); }
});

moderationRoutes.delete('/notes/:id', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, vs } = scope(req);
    if ((await prisma.moderationNote.deleteMany({ where: { id: idOf(req), ...vs } })).count === 0) throw new AppError(404, 'Note not found', undefined, 'ENTRY_GONE');
    res.status(204).send();
  } catch (err) { next(err); }
});

// --- Warnings ---------------------------------------------------------------------------

// Into the case named, else the client's open one, else one of its own that counts as done at once.
// { notify: true }: the client is told; `language` picks the default text when the admin has set none.
moderationRoutes.post('/warnings', ...MAY_WRITE, async (req: Request, res: Response, next) => {
  try {
    const { prisma, pool, vs, by } = scope(req);
    const uid = uidOf(req.body?.uid);
    const reason = text(req.body.reason, 'reason', L.reasonMax);
    const { durationMs, caseId } = req.body;
    if (durationMs !== undefined && durationMs !== null && !(Number.isFinite(durationMs) && durationMs >= 60_000 && durationMs <= MODERATION_WARNING_MAX_MS)) {
      throw new AppError(400, 'durationMs must be between one minute and ten years, or null for a warning that does not expire');
    }
    const client = pool.getClient(vs.serverConfigId);
    const profile = await profileOrRefuse(client, vs.sid, uid);
    await assertProfilesNotProtected(req, client, [profile.cldbid]);

    const now = new Date();
    const warning = { ...vs, ...by, clientUid: uid, reason, createdAt: now, expiresAt: durationMs ? new Date(now.getTime() + durationMs) : null };
    const row = await prisma.$transaction(async (tx) => {
      let target: { id: number } | null;
      if (caseId !== undefined && caseId !== null) {
        target = await tx.moderationCase.findFirst({ where: { id: targetIds([caseId], 'caseId')[0], ...vs, clientUid: uid } });
        if (!target) throw new AppError(404, 'Case not found', undefined, 'CASE_NOT_FOUND');
      } else {
        target = await openCaseOf(tx, vs, uid);
      }
      if (target) await tx.moderationCase.update({ where: { id: target.id }, data: { updatedAt: now } });
      else {
        target = await tx.moderationCase.create({
          data: { ...vs, ...by, clientUid: uid, clientNickname: profile.nickname, title: caseTitle(reason), status: 'done', closedAt: now, closedBy: by.createdBy },
        });
      }
      return tx.moderationWarning.create({ data: { ...warning, caseId: target.id } });
    });
    if (req.body.notify !== true) { res.status(201).json((await toWarnings(prisma, [row]))[0]); return; }
    const message = renderWarningNotice((await getModerationSettings(prisma, vs)).notice, req.body.language === 'de' ? 'de' : 'en',
      { client: profile.nickname, reason, expiresAt: row.expiresAt?.getTime() ?? null });
    const { notice, pending } = await tellWarned(client, vs.sid, uid, message);
    const told = { notice: JSON.stringify(notice), pendingNotice: pending ? message : null };
    await prisma.moderationWarning.updateMany({ where: { id: row.id }, data: told });
    res.status(201).json((await toWarnings(prisma, [{ ...row, ...told }]))[0]);
  } catch (err) { next(err); }
});

moderationRoutes.post('/warnings/:id/lift', ...MAY_WRITE, async (req: Request, res: Response, next) => {
  try {
    const { prisma, vs, by } = scope(req);
    const id = idOf(req);
    const liftReason = text(req.body?.reason, 'reason', L.reasonMax);
    const { count } = await prisma.moderationWarning.updateMany({
      where: { id, ...vs, liftedAt: null }, data: { liftedAt: new Date(), liftedBy: by.createdBy, liftReason },
    });
    const row = await prisma.moderationWarning.findFirst({ where: { id, ...vs } });
    if (!row) throw new AppError(404, 'Warning not found', undefined, 'ENTRY_GONE');
    if (count === 0) throw new AppError(409, `${row.liftedBy} has already lifted this warning`, undefined, 'WARNING_LIFTED');
    await touch(prisma, row.caseId);
    res.json((await toWarnings(prisma, [row]))[0]);
  } catch (err) { next(err); }
});

moderationRoutes.delete('/warnings/:id', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, vs } = scope(req);
    if ((await prisma.moderationWarning.deleteMany({ where: { id: idOf(req), ...vs } })).count === 0) throw new AppError(404, 'Warning not found', undefined, 'ENTRY_GONE');
    res.status(204).send();
  } catch (err) { next(err); }
});

// --- Suggestions after several warnings -----------------------------------------------------

// { uid, key, reason }: `key` names the suggestion the caller saw. Banning and kicking take their own right as well.
moderationRoutes.post('/suggestion/apply', ...MAY_WRITE, async (req: Request, res: Response, next) => {
  try {
    const { prisma, pool, vs } = scope(req);
    await applySuggestion(req, prisma, pool.getClient(vs.serverConfigId), vs, uidOf(req.body?.uid), req.body.key, text(req.body.reason, 'reason', L.reasonMax));
    res.status(204).send();
  } catch (err) { next(err); }
});

moderationRoutes.post('/suggestion/dismiss', ...MAY_WRITE, async (req: Request, res: Response, next) => {
  try {
    const { prisma, vs } = scope(req);
    await dismissSuggestion(req, prisma, vs, uidOf(req.body?.uid), req.body.key, text(req.body.reason, 'reason', L.reasonMax));
    res.status(204).send();
  } catch (err) { next(err); }
});

// --- Cases --------------------------------------------------------------------------------

// ?status=open|done, ?assignee=me|none, ?q= (title, client name, unique ID or case number)
moderationRoutes.get('/cases', requirePermission('moderation.view'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, vs } = scope(req);
    const { status, assignee } = req.query;
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) : '';
    const where: Prisma.ModerationCaseWhereInput = {
      ...vs,
      ...(status === 'open' || status === 'done' ? { status } : {}),
      ...(assignee === 'me' ? { assigneeUserId: req.user!.id } : assignee === 'none' ? { assigneeUserId: null } : {}),
    };
    const orderBy = { updatedAt: 'desc' } as const;
    const all = await prisma.moderationCase.findMany({ where, orderBy, select: { id: true, title: true, clientNickname: true, clientUid: true } });
    const hits = q ? all.filter((k) => holdsText(k.title, q) || holdsText(k.clientNickname, q) || k.clientUid === q || String(k.id) === q.replace('#', '')) : all;
    const rows = await prisma.moderationCase.findMany({ where: { id: { in: hits.slice(0, LIST_MAX).map((k) => k.id) } }, include: WITH_COUNTS, orderBy });
    res.json({ items: await toCaseSummaries(prisma, rows), total: hits.length, complaintsError: complaintsProblem(vs) } satisfies ModerationCaseList);
  } catch (err) { next(err); }
});

moderationRoutes.post('/cases', ...MAY_WRITE, async (req: Request, res: Response, next) => {
  try {
    const { prisma, pool, vs, by } = scope(req);
    const uid = uidOf(req.body?.uid);
    const title = text(req.body.title, 'title', L.titleMax);
    const note = optionalText(req.body.note, 'note', L.noteMax);
    const assigned = await assigneeFrom(req);
    const profile = await profileOrRefuse(pool.getClient(vs.serverConfigId), vs.sid, uid);
    const { id } = await prisma.moderationCase.create({
      data: {
        ...vs, ...by, ...assigned, clientUid: uid, clientNickname: profile.nickname, title,
        ...(note && { notes: { create: { ...vs, ...by, clientUid: uid, text: note } } }),
      },
    });
    res.status(201).json(await readCase(prisma, vs, id));
  } catch (err) { next(err); }
});

moderationRoutes.get('/cases/:id', requirePermission('moderation.view'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, vs } = scope(req);
    res.json(await readCase(prisma, vs, idOf(req)));
  } catch (err) { next(err); }
});

// { title } and { assigneeUserId } (null: nobody), each only when sent.
moderationRoutes.put('/cases/:id', ...MAY_WRITE, async (req: Request, res: Response, next) => {
  try {
    const { prisma, vs } = scope(req);
    const { id } = await ownCase(req);
    await prisma.moderationCase.update({
      where: { id },
      data: {
        ...(req.body?.title !== undefined && { title: text(req.body.title, 'title', L.titleMax) }),
        ...(req.body?.assigneeUserId !== undefined && await assigneeFrom(req)),
      },
    });
    res.json(await readCase(prisma, vs, id));
  } catch (err) { next(err); }
});

/** Open -> done and back; 409 when somebody else was faster. */
const setStatus = (to: 'done' | 'open') => async (req: Request, res: Response, next: (err: unknown) => void) => {
  try {
    const { prisma, vs, by } = scope(req);
    const { id } = await ownCase(req);
    const data = to === 'done'
      ? { status: to, closedAt: new Date(), closedBy: by.createdBy, closingNote: optionalText(req.body?.closingNote, 'closingNote', L.closingNoteMax) }
      : { status: to, closedAt: null, closedBy: null, closingNote: null };
    if ((await prisma.moderationCase.updateMany({ where: { id, status: to === 'done' ? 'open' : 'done' }, data })).count === 0) {
      throw new AppError(409, to === 'done' ? 'This case is already done' : 'This case is already open', undefined, 'CASE_STATUS_CHANGED');
    }
    if (to === 'done') forgetComplaints(req);
    res.json(await readCase(prisma, vs, id));
  } catch (err) { next(err); }
};
moderationRoutes.post('/cases/:id/close', ...MAY_WRITE, setStatus('done'));
moderationRoutes.post('/cases/:id/reopen', ...MAY_WRITE, setStatus('open'));

// With its reports, warnings and notes; the kicks and bans stay in the client's history.
moderationRoutes.delete('/cases/:id', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, vs } = scope(req);
    const { id } = await ownCase(req);
    await dropComplaints(prisma, vs, { id });
    await prisma.moderationCase.delete({ where: { id } });
    forgetComplaints(req);
    res.status(204).send();
  } catch (err) { next(err); }
});

moderationRoutes.post('/cases/:id/notes', ...MAY_WRITE, async (req: Request, res: Response, next) => {
  try {
    const { prisma, vs, by } = scope(req);
    const { id, clientUid } = await ownCase(req);
    const row = await prisma.moderationNote.create({ data: { ...vs, ...by, clientUid, caseId: id, text: text(req.body?.text, 'text', L.noteMax) } });
    await touch(prisma, id);
    res.status(201).json((await toNotes(prisma, [row]))[0]);
  } catch (err) { next(err); }
});

// --- Punishment groups -------------------------------------------------------------------

// One of the groups an admin named, for a time. groups.members is not needed: that list is the limit.
moderationRoutes.post('/cases/:id/punishments', ...MAY_WRITE, async (req: Request, res: Response, next) => {
  try {
    const { prisma, pool, vs } = scope(req);
    const { id, clientUid } = await ownCase(req);
    const [sgid] = targetIds([req.body?.sgid], 'sgid');
    const problem = tempGroupDurationProblem(req.body.durationMs);
    if (problem) throw new AppError(400, problem);
    const client = pool.getClient(vs.serverConfigId);
    if (!(await listPunishmentGroups(prisma, client, vs)).some((g) => g.sgid === sgid)) {
      throw new AppError(403, 'This server group is not one of the punishment groups of this virtual server', undefined, 'NOT_A_PUNISHMENT_GROUP');
    }
    const { cldbid } = await profileOrRefuse(client, vs.sid, clientUid);
    await assertProfilesNotProtected(req, client, [cldbid]);
    const row = await grantTemporaryGroup(prisma, client, {
      ...vs, sgid, cldbid, expiresAt: new Date(Date.now() + req.body.durationMs), grantedByUserId: req.user!.id, grantedBy: req.user!.username, caseId: id,
    });
    await touch(prisma, id);
    res.status(201).json(toTempGroupEntry(row));
  } catch (err) { next(err); }
});

// Takes a punishment group of this case away before its time.
moderationRoutes.post('/cases/:id/punishments/:punishmentId/revoke', ...MAY_WRITE, async (req: Request, res: Response, next) => {
  try {
    const { prisma, pool, vs } = scope(req);
    const { id } = await ownCase(req);
    const row = await prisma.temporaryServerGroup.findFirst({ where: { id: idOf(req, 'punishmentId'), caseId: id, ...vs } });
    if (!row) throw new AppError(404, 'This case has no such punishment', undefined, 'ENTRY_GONE');
    const updated = row.endedAt ? null : await applyRevokeResult(prisma, row, await removeMembership(pool, row));
    if (!updated) throw new AppError(409, 'This membership has already ended', undefined, 'TEMP_GROUP_ENDED');
    await touch(prisma, id);
    res.json(toTempGroupEntry(updated));
  } catch (err) { next(err); }
});
