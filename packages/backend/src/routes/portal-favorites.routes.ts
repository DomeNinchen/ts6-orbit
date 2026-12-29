import { Router, Request, Response, NextFunction } from 'express';
import type { PortalFavoritePlayed, PortalFavoritesView } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../middleware/error-handler.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { canRunCommand } from '../utils/command-permissions.js';
import { ChangeLimiter } from '../utils/portal-groups.js';
import { virtualServerOfPort } from '../utils/vs-access.js';
import { fromFavorite, listFavorites } from '../voice/music-favorites.js';
import { placeRequest } from '../voice/music-requests.js';
import type { VoiceBot } from '../voice/voice-bot.js';
import type { VoiceBotManager } from '../voice/voice-bot-manager.js';

// The portal function "Favorites" (#704), mounted behind portalAuth and requirePortalFeature('favorites') in
// portal.routes.ts: the signed-in identity's own list, saved in chat with !fav. Playing one is a request like
// !play: the same right, blocklist and limits, and it never interrupts what is playing.
export const portalFavoriteRoutes: Router = Router();

const PLAYS_PER_MINUTE = 10;
export const portalPlayLimiter = new ChangeLimiter(PLAYS_PER_MINUTE, 60_000);

const prismaOf = (req: Request) => req.app.locals.prisma as PrismaClient;
const groupsOf = (req: Request) => req.portalGroups!.map((g) => g.sgid).join(',');
const mayPlay = (req: Request) => canRunCommand(prismaOf(req), req.portalUser!.serverConfigId, 'play', async () => groupsOf(req));

/** The connected music bots on the identity's own virtual server. */
async function botsFor(req: Request): Promise<VoiceBot[]> {
  const { serverConfigId, sid } = req.portalUser!;
  const manager = req.app.locals.voiceBotManager as VoiceBotManager;
  const pool = req.app.locals.connectionPool as ConnectionPool;
  const out: VoiceBot[] = [];
  for (const { id } of manager.listBots()) {
    const bot = manager.getBot(id);
    if (!bot || bot.currentConfig.serverConfigId !== serverConfigId || !['connected', 'playing', 'paused'].includes(bot.status)) continue;
    if (await virtualServerOfPort(pool, serverConfigId, bot.currentConfig.serverPort) === sid) out.push(bot);
  }
  return out;
}

portalFavoriteRoutes.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = req.portalUser!;
    const allowed = await mayPlay(req);
    const view: PortalFavoritesView = {
      favorites: (await listFavorites(prismaOf(req), user.serverConfigId, user.uid)).map(({ id, title, artist, url }) => ({ id, title, artist, url })),
      bots: allowed ? (await botsFor(req)).map((b) => ({ id: b.id, name: b.currentConfig.nickname, nowPlaying: b.nowPlaying?.title ?? null })) : [],
      mayPlay: allowed,
    };
    res.json(view);
  } catch (err) { next(err); }
});

const ownFavorite = (req: Request) => {
  const { serverConfigId, uid } = req.portalUser!;
  return { id: Number.parseInt(String(req.params.id)) || 0, serverConfigId, uid };
};

portalFavoriteRoutes.delete('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { count } = await prismaOf(req).musicFavorite.deleteMany({ where: ownFavorite(req) });
    if (!count) throw new AppError(404, 'Favorite not found', undefined, 'FAVORITE_GONE');
    res.status(204).end();
  } catch (err) { next(err); }
});

portalFavoriteRoutes.post('/:id/play', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = req.portalUser!;
    if (!(await mayPlay(req))) throw new AppError(403, 'Your server groups may not request music', undefined, 'PLAY_NOT_ALLOWED');
    const favorite = await prismaOf(req).musicFavorite.findFirst({ where: ownFavorite(req) });
    if (!favorite) throw new AppError(404, 'Favorite not found', undefined, 'FAVORITE_GONE');
    const bot = (await botsFor(req)).find((b) => b.id === req.body?.botId);
    if (!bot) throw new AppError(409, 'This music bot is not connected', undefined, 'BOT_GONE');
    if (!portalPlayLimiter.take(user.id)) throw new AppError(429, `At most ${PLAYS_PER_MINUTE} requests per minute`, String(PLAYS_PER_MINUTE), 'TOO_FAST');
    const who = { key: `ts:${user.uid}`, name: user.nickname, groups: async () => groupsOf(req) };
    const { queued, position } = await placeRequest(prismaOf(req), bot, who, fromFavorite(prismaOf(req), bot, favorite));
    // Its place behind the playing title
    const played: PortalFavoritePlayed = { queued, position: queued ? position - (bot.queue.index + 1) : 0 };
    res.json(played);
  } catch (err) { next(err); }
});
