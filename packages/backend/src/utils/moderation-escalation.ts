import type { Request } from 'express';
import { MODERATION_LIMITS, moderationSuggestion, TEMP_GROUP_OPEN_STATES, type ModerationDecisionEntry, type ModerationRule, type ModerationSuggestion, type UserPermission } from '@ts6/common';
import type { ModerationWarning, PrismaClient } from '../generated/prisma/client.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { answerLost, isAlreadyDone } from '../bot-engine/retry.js';
import { AppError, TSApiError } from '../middleware/error-handler.js';
import { getModerationSettings, listPunishmentGroups, profileOrRefuse, type VsRef } from './moderation.js';
import { banidsOf, recordModeration, webOrigin } from './moderation-history.js';
import { assertProfilesNotProtected } from './protected-groups.js';
import { mayRole } from './role-table.js';
import { grantTemporaryGroup, moveDeadline, type TempGroupGrant } from './temporary-groups.js';
import { withAvatars } from './user-avatar.js';

// Suggestions after several warnings (#703). Nothing here runs by itself: a moderator carries one out or dismisses it.

type Outcome = ModerationDecisionEntry['outcome'];
const changed = () => new AppError(409, 'This suggestion no longer holds: a warning or rule has changed, or somebody else was faster', undefined, 'SUGGESTION_CHANGED');

export async function suggestionFor(prisma: PrismaClient, vs: VsRef, uid: string, warnings: ModerationWarning[]): Promise<ModerationSuggestion | null> {
  const { rules } = await getModerationSettings(prisma, vs);
  if (rules.length === 0) return null;
  const last = await prisma.moderationSuggestion.aggregate({ where: { ...vs, clientUid: uid }, _max: { lastWarningId: true } });
  return moderationSuggestion(rules, warnings, last._max.lastWarningId ?? 0);
}

export async function decisionsOf(prisma: PrismaClient, vs: VsRef, uid: string): Promise<ModerationDecisionEntry[]> {
  const rows = await prisma.moderationSuggestion.findMany({ where: { ...vs, clientUid: uid }, orderBy: { id: 'desc' } });
  const shown = rows.map((r) => ({ ...r, outcome: r.outcome as Outcome, rule: JSON.parse(r.rule) as ModerationRule })).filter((r) => r.outcome !== 'applied' || r.rule.action === 'group');
  return (await withAvatars(prisma, shown, (r) => ({ id: r.createdByUserId }))).map((r) => ({
    id: r.id, outcome: r.outcome, rule: r.rule, reason: r.reason, createdAt: r.createdAt.toISOString(), createdBy: r.createdBy,
    ...(r.userAvatar && { userAvatar: r.userAvatar }),
  }));
}

/** The suggestion the caller saw, if it still is the one, and its row: whoever writes that first has it. */
async function claim(req: Request, prisma: PrismaClient, vs: VsRef, uid: string, key: unknown, outcome: Outcome, reason: string) {
  const warnings = await prisma.moderationWarning.findMany({ where: { ...vs, clientUid: uid } });
  const suggestion = await suggestionFor(prisma, vs, uid, warnings);
  if (!suggestion || suggestion.key !== key) throw changed();
  const row = await prisma.moderationSuggestion.create({
    data: {
      ...vs, clientUid: uid, lastWarningId: suggestion.warningIds[0], outcome, rule: JSON.stringify(suggestion.rule), reason,
      createdBy: req.user!.username, createdByUserId: req.user!.id,
    },
  }).catch((err) => { throw err?.code === 'P2002' ? changed() : err; });
  // It belongs to the case of the newest warning that counted.
  return { rule: suggestion.rule, caseId: warnings.find((w) => w.id === suggestion.warningIds[0])!.caseId, row };
}

export async function dismissSuggestion(req: Request, prisma: PrismaClient, vs: VsRef, uid: string, key: unknown, reason: string): Promise<void> {
  await claim(req, prisma, vs, uid, key, 'dismissed', reason);
}

/** Runs what changes something on TeamSpeak: without an answer it may have been carried out all the same. */
async function change<T>(run: Promise<T>): Promise<T> {
  try {
    return await run;
  } catch (err) {
    if (!answerLost(err)) throw err;
    throw new AppError(502, 'TeamSpeak did not answer, so it is not known whether this was carried out. Check the client on TeamSpeak; the suggestion counts as handled', undefined, 'SUGGESTION_UNCONFIRMED');
  }
}

/** Kicking and banning keep their own right; a punishment group is covered by moderation.manage. */
const RIGHT: Partial<Record<ModerationRule['action'], UserPermission>> = { kick: 'clients.kick', ban: 'clients.ban' };

export async function applySuggestion(req: Request, prisma: PrismaClient, client: WebQueryClient, vs: VsRef, uid: string, key: unknown, reason: string): Promise<void> {
  const profile = await profileOrRefuse(client, vs.sid, uid);
  await assertProfilesNotProtected(req, client, [profile.cldbid]);
  const { rule, caseId, row } = await claim(req, prisma, vs, uid, key, 'unconfirmed', reason);
  try {
    const right = RIGHT[rule.action];
    if (right && !mayRole(req.user!.role, right)) throw new AppError(403, 'Insufficient permissions', undefined, 'ROLE_FORBIDDEN');
    if (rule.action === 'kick' && reason.length > MODERATION_LIMITS.kickReasonMax) {
      throw new AppError(400, `A kicked client sees at most ${MODERATION_LIMITS.kickReasonMax} characters of the reason`);
    }
    if (rule.action === 'group') {
      if (!(await listPunishmentGroups(prisma, client, vs)).some((g) => g.sgid === rule.sgid)) {
        throw new AppError(403, 'This server group is not one of the punishment groups of this virtual server', undefined, 'NOT_A_PUNISHMENT_GROUP');
      }
      await punish(prisma, client, {
        ...vs, sgid: rule.sgid!, cldbid: profile.cldbid, expiresAt: new Date(Date.now() + rule.durationMs), grantedByUserId: req.user!.id, grantedBy: req.user!.username, caseId,
      });
    } else {
      const list = await client.execute(vs.sid, 'clientlist', { '-uid': '' }) as Array<Record<string, unknown>>;
      const clids = (Array.isArray(list) ? list : []).filter((c) => String(c.client_type) === '0' && c.client_unique_identifier === uid).map((c) => Number(c.clid));
      const record = { person: { uid, nickname: profile.nickname }, reason, caseId };
      if (rule.action === 'kick') {
        if (!await kick(client, vs.sid, clids, reason)) throw new AppError(409, 'This client is not online, so there is nobody to kick', undefined, 'CLIENT_OFFLINE');
        await recordModeration(prisma, webOrigin(req), [{ ...record, kind: 'kick' }]);
      } else {
        const time = rule.durationMs / 1000;
        const banids = await ban(client, vs.sid, uid, profile.nickname, clids[0], time, reason);
        await recordModeration(prisma, webOrigin(req), [{ ...record, kind: 'ban', durationSeconds: time, banids }]);
      }
    }
  } catch (err) {
    // Nothing was done, so the suggestion stands again - unless nobody can say.
    if (!(err instanceof AppError && ['SUGGESTION_UNCONFIRMED', 'TEMP_GROUP_UNCONFIRMED'].includes(err.code ?? ''))) {
      await prisma.moderationSuggestion.deleteMany({ where: { id: row.id } });
    }
    throw err;
  }
  // It is done: nothing from here on may say otherwise.
  try {
    await prisma.moderationSuggestion.updateMany({ where: { id: row.id }, data: { outcome: 'applied' } });
    await prisma.moderationCase.updateMany({ where: { id: caseId }, data: { updatedAt: new Date() } });
  } catch (err: any) {
    console.warn(`[Moderation] Could not note that suggestion ${row.id} was carried out: ${err?.message ?? err}`);
  }
}

/** Gives the punishment group. One the client still has from an earlier suggestion runs on, to the later of both ends. */
async function punish(prisma: PrismaClient, client: WebQueryClient, grant: TempGroupGrant): Promise<void> {
  const { serverConfigId, sid, sgid, cldbid, expiresAt } = grant;
  const running = await prisma.temporaryServerGroup.findFirst({ where: { serverConfigId, sid, sgid, cldbid, state: { in: [...TEMP_GROUP_OPEN_STATES] } } });
  if (!running) { await grantTemporaryGroup(prisma, client, grant); return; }
  const groups: Array<{ sgid: string }> = await client.execute(sid, 'servergroupsbyclientid', { cldbid });
  if (running.expiresAt < expiresAt && !await moveDeadline(prisma, running.id, expiresAt)) {
    await grantTemporaryGroup(prisma, client, grant); // it ended a moment ago
    return;
  }
  // Somebody has taken it away in TeamSpeak. The deadline is set by now: should the answer get lost, it ends when it should.
  if (!groups.some((g) => Number(g.sgid) === sgid)) {
    await change(client.execute(sid, 'servergroupaddclient', { sgid, cldbid })).catch((err) => {
      if (!isAlreadyDone('servergroupaddclient', undefined, err)) throw err;
    });
  }
}

/** Off every connection of the client; false when there was none. */
async function kick(client: WebQueryClient, sid: number, clids: number[], reason: string): Promise<boolean> {
  let kicked = false;
  for (const clid of clids) {
    try {
      await change(client.executeJsonBody(sid, 'clientkick', { clid, reasonid: 5, reasonmsg: reason }));
      kicked = true;
    } catch (err) {
      if (kicked || (err instanceof TSApiError && err.code === 512)) continue; // gone on its own
      throw err;
    }
  }
  return kicked;
}

/** Online as on the Clients page (address, unique ID, myTeamSpeak ID), offline by unique ID. */
async function ban(client: WebQueryClient, sid: number, uid: string, nickname: string, clid: number | undefined, time: number, banreason: string): Promise<number[]> {
  if (clid !== undefined) {
    try {
      return banidsOf(await change(client.executeJsonBody(sid, 'banclient', { clid, time, banreason })));
    } catch (err) {
      if (!(err instanceof TSApiError) || err.code !== 512) throw err; // left meanwhile
    }
  }
  return banidsOf(await change(client.executeJsonBody(sid, 'banadd', { uid, time, banreason, lastnickname: nickname.slice(0, 100) || undefined })));
}
