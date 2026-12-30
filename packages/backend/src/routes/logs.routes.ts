import { Router, Request, Response } from 'express';
import { requireRole } from '../middleware/rbac.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';

export const logRoutes: Router = Router({ mergeParams: true });

const getClient = (req: Request) => {
  const pool: ConnectionPool = req.app.locals.connectionPool;
  return pool.getClient(Number.parseInt(String(req.params.configId)));
};
const getSid = (req: Request) => Number.parseInt(String(req.params.sid));

// The server log carries client addresses and the actions of every admin. The
// Server Logs page is admin-only in the UI, so the whole router is - reads included.
logRoutes.use(requireRole('admin'));

logRoutes.get('/', async (req: Request, res: Response, next) => {
  try {
    res.json(await getClient(req).execute(getSid(req), 'logview', {
      lines: req.query.lines || 100,
      reverse: req.query.reverse || 1,
      instance: req.query.instance || 0,
      begin_pos: req.query.begin_pos,
    }));
  } catch (err) { next(err); }
});

logRoutes.post('/', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { loglevel, logmsg } = req.body;
    res.json(await getClient(req).execute(getSid(req), 'logadd', { loglevel, logmsg }));
  } catch (err) { next(err); }
});
