import { Router, type NextFunction, type Request, type Response } from 'express';
import { systemStatus } from '../utils/system-status.js';

/** The System page: how the manager itself is doing. Mounted behind the admin check. */
export const systemRoutes: Router = Router();

systemRoutes.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { prisma, botEngine, tsLoginJournal } = req.app.locals;
    res.json(await systemStatus(prisma, botEngine, tsLoginJournal));
  } catch (err) { next(err); }
});
