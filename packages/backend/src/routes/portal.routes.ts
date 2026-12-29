import { Router, Request, Response, NextFunction } from 'express';
import type { PortalProfile, PortalServerEntry } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { AppError, TSApiError } from '../middleware/error-handler.js';
import { portalAuth, requirePortalFeature } from '../middleware/portal-auth.js';
import { portalGroupRoutes } from './portal-groups.routes.js';
import { portalRankRoutes } from './portal-rank.routes.js';
import { portalChannelRoutes } from './portal-channel.routes.js';
import { portalFavoriteRoutes } from './portal-favorites.routes.js';
import { portalReportRoutes, portalWarningRoutes } from './portal-moderation.routes.js';
import { portalTicketRoutes } from './portal-tickets.routes.js';
import { PortalCodes } from '../utils/portal-codes.js';
import { endPortalSignIn, issuePortalTokens, refreshPortalTokens } from '../utils/portal-auth.js';
import {
  findPortalIdentity,
  getPortalSettings,
  portalAllows,
  portalClient,
  portalCodeMessage,
  portalFeaturesFor,
  portalServerName,
  readPortalGroups,
} from '../utils/portal.js';
import { parseClientList } from '../utils/support-queue.js';

// The self-service portal's public API (roadmap #28/#29), mounted in front of authMiddleware and never
// behind it: sign-in by one-time code, the portal's own token refresh, and the signed-in user's own data.
// Every route of a virtual server whose portal is off answers 404.
//
// A portal function (stage 2) mounts its router here:
//   portalRoutes.use('/<function id>', portalAuth, requirePortalFeature('<function id>'), router);
// Every route here other than the sign-in ones must refuse a request without a portal sign-in, and a
// function's routes must sit behind its rights check; middleware/access-matrix.test.ts fails for one that
// does not. A function answers the TeamSpeak errors it expects itself, with its own message (a group that
// cannot be given, ...); portalErrors below is only the safety net for the rest.
export const portalRoutes: Router = Router();
export const portalCodes = new PortalCodes();

// Roadmap #30: users give themselves the server groups the admin made selectable.
portalRoutes.use('/groups', portalAuth, requirePortalFeature('groups'), portalGroupRoutes);
// Roadmap #39: the own rank progress, and the top 10 when the admin allows it.
portalRoutes.use('/rank', portalAuth, requirePortalFeature('rank'), portalRankRoutes);
// Issue #704: the own music favorites, and playing one on a music bot of this virtual server.
portalRoutes.use('/favorites', portalAuth, requirePortalFeature('favorites'), portalFavoriteRoutes);
// Issue #706: one own channel per identity, below the channel the admin chose.
portalRoutes.use('/channel', portalAuth, requirePortalFeature('channel'), portalChannelRoutes);
// Issue #706: the own support tickets, answered by the team in the web interface.
portalRoutes.use('/tickets', portalAuth, requirePortalFeature('tickets'), portalTicketRoutes);
// Issue #706: reporting somebody to the team, and the own warnings.
portalRoutes.use('/reports', portalAuth, requirePortalFeature('reports'), portalReportRoutes);
portalRoutes.use('/warnings', portalAuth, requirePortalFeature('warnings'), portalWarningRoutes);

const IDENTITY_MAX = 128;

const prismaOf = (req: Request) => req.app.locals.prisma as PrismaClient;
const poolOf = (req: Request) => req.app.locals.connectionPool as ConnectionPool;

// The virtual servers the portal is open on, for the sign-in page, with the operator's links.
portalRoutes.get('/servers', async (req: Request, res: Response, next) => {
  try {
    const prisma = prismaOf(req);
    const rows = await prisma.portalSettings.findMany({ include: { serverConfig: { select: { enabled: true } } } });
    const out: PortalServerEntry[] = [];
    for (const row of rows) {
      if (!row.serverConfig.enabled) continue;
      const settings = await getPortalSettings(prisma, row.serverConfigId, row.sid);
      if (!settings.enabled) continue;
      const client = poolOf(req).tryGetClient(row.serverConfigId);
      // Without TeamSpeak's own name: a neutral one, never the connection's name in the manager (an admin's label).
      const fallback = `TeamSpeak #${row.sid}`;
      out.push({
        configId: row.serverConfigId,
        sid: row.sid,
        name: client ? await portalServerName(client, row.sid, fallback) : fallback,
        privacyUrl: settings.privacyUrl,
        imprintUrl: settings.imprintUrl,
      });
    }
    res.json(out);
  } catch (err) { next(err); }
});

/**
 * Starts a sign-in. The answer is the same whoever was named (his decision 3) and comes before the
 * TeamSpeak lookup, so neither its content nor its timing tells whether the identity exists or is online.
 */
portalRoutes.post('/login/request', async (req: Request, res: Response, next) => {
  try {
    const configId = Number(req.body?.configId);
    const sid = Number(req.body?.sid);
    const identity = req.body?.identity;
    if (!Number.isInteger(configId) || !Number.isInteger(sid) || sid < 1) throw new AppError(400, 'configId and sid are required');
    if (typeof identity !== 'string' || !identity.trim() || identity.length > IDENTITY_MAX) throw new AppError(400, 'identity must be a nickname or a unique ID');
    const prisma = prismaOf(req);
    const settings = await getPortalSettings(prisma, configId, sid);
    if (!settings.enabled) throw new AppError(404, 'Not found');
    const client = portalClient(poolOf(req), configId);
    const { requestId, code } = portalCodes.open(configId, sid);
    res.json({ requestId });

    void (async () => {
      const online = parseClientList(await client.execute(sid, 'clientlist', { '-uid': '', '-groups': '' }));
      const mine = findPortalIdentity(online, identity);
      if (!mine.length || !portalAllows(settings, mine.flatMap((c) => c.groups))) return;
      if (!portalCodes.attach(requestId, { uid: mine[0].uid, cldbid: mine[0].cldbid, nickname: mine[0].nickname })) return;
      const msg = portalCodeMessage(settings, code);
      for (const c of mine) {
        await client.execute(sid, 'sendtextmessage', { targetmode: 1, target: c.clid, msg })
          .catch((err: any) => console.warn(`[Portal] Code to clid ${c.clid} on ${configId}/${sid} failed: ${err?.code ?? ''} ${err?.message ?? err}`));
      }
    })().catch((err: any) => console.warn(`[Portal] Sign-in lookup on ${configId}/${sid} failed: ${err?.code ?? ''} ${err?.message ?? err}`));
  } catch (err) { next(err); }
});

// The code from the private message: links the identity (first time) and signs it in.
portalRoutes.post('/login/verify', async (req: Request, res: Response, next) => {
  try {
    const { requestId, code } = req.body ?? {};
    if (typeof requestId !== 'string' || typeof code !== 'string') throw new AppError(400, 'requestId and code are required');
    const hit = portalCodes.verify(requestId, code);
    if (!hit) throw new AppError(401, 'The code is wrong or no longer valid');
    const prisma = prismaOf(req);
    if (!(await getPortalSettings(prisma, hit.configId, hit.sid)).enabled) throw new AppError(404, 'Not found');
    const { uid, cldbid, nickname } = hit.identity;
    const user = await prisma.portalUser.upsert({
      where: { serverConfigId_sid_uid: { serverConfigId: hit.configId, sid: hit.sid, uid } },
      create: { serverConfigId: hit.configId, sid: hit.sid, uid, cldbid, nickname },
      update: { cldbid, nickname, lastLoginAt: new Date() },
    });
    res.json(await issuePortalTokens(prisma, user));
  } catch (err) { next(err); }
});

portalRoutes.post('/auth/refresh', async (req: Request, res: Response, next) => {
  try {
    const token = req.body?.refreshToken;
    if (typeof token !== 'string' || !token) throw new AppError(400, 'Refresh token required');
    const tokens = await refreshPortalTokens(prismaOf(req), token);
    if (!tokens) throw new AppError(401, 'Invalid refresh token');
    res.json(tokens);
  } catch (err) { next(err); }
});

portalRoutes.post('/auth/logout', async (req: Request, res: Response, next) => {
  try {
    const token = req.body?.refreshToken;
    if (typeof token === 'string' && token) await endPortalSignIn(prismaOf(req), token);
    res.status(204).send();
  } catch (err) { next(err); }
});

/**
 * "My profile" (read-only, the signed-in identity's own data only), plus what the portal frame needs:
 * the functions this identity may open right now and the operator's links.
 */
portalRoutes.get('/me', portalAuth, async (req: Request, res: Response, next) => {
  try {
    const user = req.portalUser!;
    const settings = req.portalSettings!;
    const prisma = prismaOf(req);
    const client = portalClient(poolOf(req), user.serverConfigId);
    const online = parseClientList(await client.execute(user.sid, 'clientlist', { '-uid': '', '-groups': '' })).filter((c) => c.uid === user.uid);
    const groups = await readPortalGroups(client, user.sid, user.cldbid);
    const groupIds = groups.map((g) => g.sgid);
    if (!portalAllows(settings, groupIds)) throw new AppError(403, 'Your server groups do not give access to the portal');
    const nickname = online[0]?.nickname ?? user.nickname;
    if (nickname !== user.nickname) await prisma.portalUser.update({ where: { id: user.id }, data: { nickname } });
    const profile: PortalProfile = {
      serverName: await portalServerName(client, user.sid, `TeamSpeak #${user.sid}`),
      uid: user.uid,
      nickname,
      online: online.length > 0,
      groups,
      linkedAt: user.createdAt.toISOString(),
      features: portalFeaturesFor(settings, groupIds),
      privacyUrl: settings.privacyUrl,
      imprintUrl: settings.imprintUrl,
    };
    res.json(profile);
  } catch (err) { next(err); }
});

/**
 * Mounted right behind portalRoutes for the whole /api/portal path (app.ts), so it covers every portal
 * route wherever it sits: a TeamSpeak error reaches the visitor as a plain 503. TeamSpeak's own text (or
 * the network error, which names the server's internal address) stays in the server log.
 */
export function portalErrors(err: unknown, req: Request, res: Response, next: NextFunction): void {
  if (!(err instanceof TSApiError) || res.headersSent) { next(err); return; }
  console.warn(`[Portal] ${req.method} ${req.originalUrl.split('?')[0]}: TeamSpeak error ${err.code} ${err.message}`);
  res.status(503).json({ error: 'The TeamSpeak server cannot be reached right now' });
}
