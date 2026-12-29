import { Router, Request, Response, NextFunction } from 'express';
import { MODERATION_LIMITS, PORTAL_REPORTS_PER_DAY, type PortalReportsView, type PortalWarningEntry } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import type { VoiceBotManager } from '../voice/voice-bot-manager.js';
import { AppError } from '../middleware/error-handler.js';
import { createReportCase, profileOf } from '../utils/moderation.js';
import { isClientUid } from '../utils/moderation-history.js';
import { portalClient } from '../utils/portal.js';
import { ChangeLimiter, oneAtATime } from '../utils/portal-groups.js';
import { parseClientList } from '../utils/support-queue.js';

// The portal functions "Report" and "Own warnings" (#706), each mounted behind portalAuth and its own
// requirePortalFeature. A report becomes a moderation case; whoever wrote it learns only whether that case is done.
export const portalReportRoutes: Router = Router();
export const portalWarningRoutes: Router = Router();

const DAY = 86_400_000;
/** Next to the stored reports: they go with a case an admin deletes, and that must not give the reporter new ones. */
export const portalReportLimiter = new ChangeLimiter(PORTAL_REPORTS_PER_DAY, DAY);
const prismaOf = (req: Request) => req.app.locals.prisma as PrismaClient;

/** The voice clients on the signed-in identity's virtual server, everybody once. */
async function online(req: Request) {
  const { serverConfigId, sid } = req.portalUser!;
  const client = portalClient(req.app.locals.connectionPool as ConnectionPool, serverConfigId);
  const rows = await client.execute(sid, 'clientlist', { '-uid': '' });
  return { client, people: new Map(parseClientList(Array.isArray(rows) ? rows : []).map((c) => [c.uid, c.nickname])) };
}

const ownReports = (req: Request) => {
  const { serverConfigId, sid, uid } = req.portalUser!;
  return { source: 'portal', reporterUid: uid, case: { serverConfigId, sid } };
};
async function leftToday(req: Request): Promise<number> {
  const stored = await prismaOf(req).moderationReport.count({ where: { ...ownReports(req), reportedAt: { gt: new Date(Date.now() - DAY) } } });
  return Math.max(0, PORTAL_REPORTS_PER_DAY - Math.max(stored, portalReportLimiter.count(req.portalUser!.id)));
}

portalReportRoutes.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const [{ people }, reports, left] = await Promise.all([
      online(req),
      prismaOf(req).moderationReport.findMany({ where: ownReports(req), include: { case: { select: { status: true } } }, orderBy: { id: 'desc' }, take: 100 }),
      leftToday(req),
    ]);
    const bots = (req.app.locals.voiceBotManager as VoiceBotManager | undefined)?.ownIdentityUids();
    res.json({
      people: [...people].filter(([uid]) => uid !== req.portalUser!.uid && !bots?.has(uid)).map(([uid, nickname]) => ({ uid, nickname })).sort((a, b) => a.nickname.localeCompare(b.nickname)),
      reports: reports.map((r) => ({ id: r.id, targetName: r.targetName ?? '', text: r.text, reportedAt: r.reportedAt.toISOString(), done: r.case.status === 'done' })),
      left,
    } satisfies PortalReportsView);
  } catch (err) { next(err); }
});

// { uid, text }: about somebody online, or whoever this virtual server knows by that unique ID.
portalReportRoutes.post('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = req.portalUser!;
    const uid = typeof req.body?.uid === 'string' ? req.body.uid.trim() : '';
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > MODERATION_LIMITS.reportMax) throw new AppError(400, `text must have 1 to ${MODERATION_LIMITS.reportMax} characters`, 'text', 'REPORT_INVALID');
    // One after the other per identity, so that the limit counts right.
    await oneAtATime(user.id, async () => {
      if (await leftToday(req) === 0) throw new AppError(429, `At most ${PORTAL_REPORTS_PER_DAY} reports in 24 hours`, String(PORTAL_REPORTS_PER_DAY), 'REPORT_LIMIT');
      const { client, people } = await online(req);
      const nickname = people.get(uid) ?? (isClientUid(uid) ? (await profileOf(client, user.sid, uid))?.nickname : undefined);
      if (nickname === undefined) throw new AppError(404, 'This virtual server has no client with this unique ID', undefined, 'REPORT_NO_CLIENT');
      const { created } = await createReportCase(prismaOf(req), {
        serverConfigId: user.serverConfigId, sid: user.sid, source: 'portal', target: { uid, nickname }, reporter: { uid: user.uid, name: user.nickname }, text,
      });
      if (!created) throw new AppError(409, 'You have already reported this person, and the team is still on it', undefined, 'REPORT_KNOWN');
      portalReportLimiter.take(user.id);
    });
    res.status(204).send();
  } catch (err) { next(err); }
});

// Nothing here says who warned or lifted, why it was lifted, or what else the team wrote down.
portalWarningRoutes.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { serverConfigId, sid, uid } = req.portalUser!;
    const rows = await prismaOf(req).moderationWarning.findMany({ where: { serverConfigId, sid, clientUid: uid }, orderBy: { id: 'desc' }, take: 100 });
    res.json(rows.map((w): PortalWarningEntry => ({
      id: w.id, reason: w.reason, createdAt: w.createdAt.toISOString(), expiresAt: w.expiresAt?.toISOString() ?? null, liftedAt: w.liftedAt?.toISOString() ?? null,
    })));
  } catch (err) { next(err); }
});
