import { Router, Request, Response } from 'express';
import { requirePermission } from '../middleware/rbac.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { banidsOf, recordModeration, recordUnban, webOrigin } from '../utils/moderation-history.js';

export const banRoutes: Router = Router({ mergeParams: true });

const getClient = (req: Request) => {
  const pool: ConnectionPool = req.app.locals.connectionPool;
  return pool.getClient(Number.parseInt(String(req.params.configId)));
};
const getSid = (req: Request) => Number.parseInt(String(req.params.sid));

// The ban list carries addresses, UIDs and reasons. The Bans page is admin-only
// in the UI, so the whole router is - reads included.

banRoutes.get('/', requirePermission('bans.view'), async (req: Request, res: Response, next) => {
  try { res.json(await getClient(req).execute(getSid(req), 'banlist')); } catch (err) { next(err); }
});

banRoutes.post('/', requirePermission('bans.manage'), async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(getSid(req), 'banadd', req.body);
    // Only a rule on a unique ID names a client; the ones on addresses and names are patterns.
    const { uid, lastnickname, banreason, time } = req.body ?? {};
    if (typeof uid === 'string' && uid) {
      await recordModeration(req.app.locals.prisma, webOrigin(req), [{
        person: { uid, nickname: String(lastnickname ?? '') }, kind: 'ban', reason: banreason, durationSeconds: time, banids: banidsOf(result),
      }]);
    }
    res.status(201).json(result);
  } catch (err) { next(err); }
});

banRoutes.delete('/:banid', requirePermission('bans.manage'), async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(getSid(req), 'bandel', { banid: String(req.params.banid) });
    await recordUnban(req.app.locals.prisma, webOrigin(req), [Number(req.params.banid)]);
    res.json(result);
  } catch (err) { next(err); }
});

banRoutes.delete('/', requirePermission('bans.manage'), async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(getSid(req), 'bandelall');
    await recordUnban(req.app.locals.prisma, webOrigin(req), 'all');
    res.json(result);
  } catch (err) { next(err); }
});
