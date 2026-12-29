import { Router, Request, Response } from 'express';
import { MUSIC_BLOCK_KINDS, MUSIC_BLOCKLIST_MAX, type MusicBlockKind } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../middleware/error-handler.js';
import { requirePermission, requireRole } from '../middleware/rbac.js';
import { normalizeBlockValue } from '../voice/music-blocklist.js';

// The music blocklist of a server connection (#704). Like the chat command permissions: whoever runs the
// music bots sees it, only an admin changes it.
export const musicBlocklistRoutes: Router = Router({ mergeParams: true });

const scope = (req: Request) => ({ prisma: req.app.locals.prisma as PrismaClient, serverConfigId: Number.parseInt(String(req.params.configId)) });
const SHOWN = { id: true, kind: true, value: true, createdAt: true } as const;

musicBlocklistRoutes.get('/', requirePermission('music.manage'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, serverConfigId } = scope(req);
    res.json(await prisma.musicBlockEntry.findMany({ where: { serverConfigId }, select: SHOWN, orderBy: [{ kind: 'asc' }, { value: 'asc' }] }));
  } catch (err) { next(err); }
});

musicBlocklistRoutes.post('/', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, serverConfigId } = scope(req);
    const { kind, value } = req.body ?? {};
    if (!MUSIC_BLOCK_KINDS.includes(kind)) throw new AppError(400, `kind must be one of: ${MUSIC_BLOCK_KINDS.join(', ')}`);
    if (typeof value !== 'string') throw new AppError(400, 'value must be a text');
    const entry = { serverConfigId, kind: kind as MusicBlockKind, value: normalizeBlockValue(kind, value) };
    if (await prisma.musicBlockEntry.findUnique({ where: { serverConfigId_kind_value: entry } })) {
      throw new AppError(409, `"${entry.value}" is already on the list`, entry.value, 'BLOCK_EXISTS');
    }
    if (await prisma.musicBlockEntry.count({ where: { serverConfigId } }) >= MUSIC_BLOCKLIST_MAX) {
      throw new AppError(409, `The list is full: at most ${MUSIC_BLOCKLIST_MAX} entries`, String(MUSIC_BLOCKLIST_MAX), 'BLOCKLIST_FULL');
    }
    res.status(201).json(await prisma.musicBlockEntry.create({ data: entry, select: SHOWN }));
  } catch (err) { next(err); }
});

musicBlocklistRoutes.delete('/:id', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, serverConfigId } = scope(req);
    const { count } = await prisma.musicBlockEntry.deleteMany({ where: { id: Number.parseInt(String(req.params.id)), serverConfigId } });
    if (!count) throw new AppError(404, 'Entry not found');
    res.status(204).end();
  } catch (err) { next(err); }
});
