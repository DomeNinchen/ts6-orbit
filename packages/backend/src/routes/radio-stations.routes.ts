import { Router, Request, Response } from 'express';
import { requirePermission } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { parseStationBody, addToLibrary } from './radio-library.routes.js';

export const radioStationRoutes: Router = Router({ mergeParams: true });

// Already scoped to the right server by the requireServerAccess middleware
// this router is mounted behind (see app.ts) - just need to widen who's
// allowed through at all.
radioStationRoutes.use(requirePermission('music.manage'));

// The built-in stations moved to the shared library (/api/radio-library, #553).

// GET / — List radio stations for this server
radioStationRoutes.get('/', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = Number.parseInt(req.params.configId as string);
    const stations = await prisma.radioStation.findMany({
      where: { serverConfigId: configId },
      orderBy: { name: 'asc' },
    });
    res.json(stations);
  } catch (err) { next(err); }
});

// POST / — Add radio station to this server's selection, and an own one to the library too (#553)
radioStationRoutes.post('/', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = Number.parseInt(req.params.configId as string);
    const data = await parseStationBody(req.body);
    const imageUrl = typeof req.body.imageUrl === 'string' && req.body.imageUrl ? req.body.imageUrl : null;

    const station = await prisma.radioStation.create({
      data: { ...data, imageUrl, serverConfigId: configId },
    });
    await addToLibrary(prisma, { ...data, imageUrl });
    res.status(201).json(station);
  } catch (err) { next(err); }
});

// DELETE /:id — Remove radio station
radioStationRoutes.delete('/:id', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const id = Number.parseInt(req.params.id as string);
    // Only a station of the server in the URL - the access check upstream was for that one
    const { count } = await prisma.radioStation.deleteMany({ where: { id, serverConfigId: Number.parseInt(req.params.configId as string) } });
    if (count === 0) throw new AppError(404, 'Radio station not found');
    res.json({ success: true });
  } catch (err) { next(err); }
});
