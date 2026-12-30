import { Router, type NextFunction, type Request, type Response } from 'express';
import type { BulkUndoAction, BulkUndoEntry } from '@ts6/common';
import type { BulkUndo, PrismaClient } from '../generated/prisma/client.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { AppError } from '../middleware/error-handler.js';
import { isDryRun, runPerTarget, sendBulk, sendPreview } from '../utils/bulk.js';
import { UNDO_PERMISSION, undoData, undoStep } from '../utils/bulk-undo.js';
import type { BulkUndoLink } from '../utils/change-log-snapshots.js';
import { targetIds } from '../utils/protected-groups.js';
import { mayRole } from '../utils/role-table.js';

/** Taking a bulk action back (R9 stage 4), mounted at .../bulk-undo. Open to every role at the mount: which right it takes depends on the action. */
export const bulkUndoRoutes: Router = Router({ mergeParams: true });

const scope = (req: Request) => ({ serverConfigId: Number.parseInt(String(req.params.configId)), sid: Number.parseInt(String(req.params.sid)) });
const permissionFor = (undo: BulkUndo) => UNDO_PERMISSION[undo.action as BulkUndoAction];

// GET / - the caller's own bulk actions of the last 24 hours, for users who cannot open the change log
bulkUndoRoutes.get('/', async (req: Request, res: Response, next) => {
  try {
    const prisma: PrismaClient = req.app.locals.prisma;
    const own = await prisma.bulkUndo.findMany({
      where: { ...scope(req), userId: req.user!.id, expiresAt: { gt: new Date() } }, orderBy: { id: 'desc' },
    });
    res.json(own.filter((u) => mayRole(req.user!.role, permissionFor(u))).map((u): BulkUndoEntry => ({
      id: u.id,
      action: u.action as BulkUndoAction,
      createdAt: u.createdAt.toISOString(),
      expiresAt: u.expiresAt.toISOString(),
      targets: undoData(u).items.map((i) => i.name),
      undoneAt: u.undoneAt?.toISOString() ?? null,
      undoneBy: u.undoneAt && u.undoneBy, // without undoneAt it is only the claim of a running undo
    })));
  } catch (err) { next(err); }
});

/** Finds the action and refuses everyone but an admin and the user who ran it, each with the right it takes. */
async function loadUndo(req: Request, res: Response, next: NextFunction) {
  try {
    const [id] = targetIds([req.params.id], 'id');
    const prisma: PrismaClient = req.app.locals.prisma;
    const undo = await prisma.bulkUndo.findFirst({ where: { id, ...scope(req) } });
    if (!undo) throw new AppError(404, 'There is no undo data for this bulk action (it is kept for 24 hours)', undefined, 'UNDO_NOT_FOUND');
    if (req.user!.role !== 'admin' && undo.userId !== req.user!.id) {
      throw new AppError(403, 'Only the user who ran this bulk action and admins can take it back', undefined, 'UNDO_NOT_YOURS');
    }
    if (!mayRole(req.user!.role, permissionFor(undo))) throw new AppError(403, 'Insufficient permissions', undefined, 'ROLE_FORBIDDEN');
    res.locals.undo = undo;
    next();
  } catch (err) { next(err); }
}

// POST /:id - with dryRun only what would happen, like every bulk action
bulkUndoRoutes.post('/:id', loadUndo, async (req: Request, res: Response, next) => {
  try {
    const undo: BulkUndo = res.locals.undo;
    if (undo.undoneAt) throw new AppError(409, 'This bulk action was already taken back', undo.undoneBy ?? undefined, 'UNDO_DONE');
    if (undo.expiresAt <= new Date()) throw new AppError(410, 'The 24 hours to take this bulk action back are over', undefined, 'UNDO_EXPIRED');

    const { sid } = scope(req);
    const data = undoData(undo);
    const dryRun = isDryRun(req);
    const pool: ConnectionPool = req.app.locals.connectionPool;
    // Reads the server first: if TeamSpeak does not answer, the undo is not used up.
    const step = await undoStep(req, pool.getClient(undo.serverConfigId), sid, data, dryRun);
    if (dryRun) return sendPreview(res, await runPerTarget(data.items, step));

    const prisma: PrismaClient = req.app.locals.prisma;
    // Claimed (undoneBy) before it runs, so two people pressing the button at once run it once; undoneAt says it is done.
    const { count } = await prisma.bulkUndo.updateMany({ where: { id: undo.id, undoneBy: null }, data: { undoneBy: req.user!.username } });
    if (count === 0) throw new AppError(409, 'This bulk action is being taken back right now', undefined, 'UNDO_RUNNING');
    const outcomes = await runPerTarget(data.items, step);
    // Nothing taken back: it can be tried again until the 24 hours are over.
    const done = outcomes.some((o) => o.status === 'ok');
    await prisma.bulkUndo.updateMany({ where: { id: undo.id }, data: done ? { undoneAt: new Date() } : { undoneBy: null } });
    res.locals.bulkUndo = {
      undoOf: { id: undo.id, action: data.action, username: undo.username, createdAt: undo.createdAt.toISOString() },
    } satisfies BulkUndoLink;
    sendBulk(res, outcomes);
  } catch (err) { next(err); }
});
