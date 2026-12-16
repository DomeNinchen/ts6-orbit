import { Router, Request, Response } from 'express';
import { requirePermission } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { validateUrl } from '../utils/url-validator.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { RadioPreset, RadioLibraryEntry } from '@ts6/common';

// The shared station library (#553): the built-in stations below plus the instance's own (RadioLibraryStation),
// the same for every server connection. A server's own selection stays RadioStation, filled from here with Add.
export const radioLibraryRoutes: Router = Router();
radioLibraryRoutes.use(requirePermission('music.manage'));

// Built-in radio station presets. Their URL is their key (hiding, deduplication).
export const RADIO_PRESETS: RadioPreset[] = [
  { name: '1LIVE', url: 'https://wdr-1live-live.icecast.wdr.de/wdr/1live/live/mp3/128/stream.mp3', genre: 'Pop/Rock' },
  { name: 'WDR 2', url: 'https://wdr-wdr2-rheinland.icecast.wdr.de/wdr/wdr2/rheinland/mp3/128/stream.mp3', genre: 'Pop' },
  { name: 'SWR3', url: 'https://liveradio.swr.de/sw282p3/swr3/play.mp3', genre: 'Pop' },
  { name: 'BigFM', url: 'https://streams.bigfm.de/bigfm-deutschland-128-mp3', genre: 'Pop/Dance' },
  { name: 'Technobase.FM', url: 'https://listen.technobase.fm/tunein-mp3-pls', genre: 'Techno/Dance' },
  { name: 'HardBase.FM', url: 'https://listen.hardbase.fm/tunein-mp3-pls', genre: 'Hardstyle' },
  { name: 'HouseTime.FM', url: 'https://listen.housetime.fm/tunein-mp3-pls', genre: 'House' },
  { name: 'TranceBase.FM', url: 'https://listen.trancebase.fm/tunein-mp3-pls', genre: 'Trance' },
  { name: 'Lofi Hip Hop', url: 'https://play.streamafrica.net/lofiradio', genre: 'Lofi/Chill' },
  { name: 'BBC Radio 1', url: 'http://stream.live.vc.bbcmedia.co.uk/bbc_radio_one', genre: 'Pop/Chart' },
  { name: 'Classic FM', url: 'https://media-ice.musicradio.com/ClassicFMMP3', genre: 'Classical' },
  { name: 'Absolute Radio', url: 'https://ais-sa5.cdnstream1.com/b75154_128mp3', genre: 'Rock' },
  { name: 'Jazz Radio', url: 'http://jazz-wr04.ice.infomaniak.ch/jazz-wr04-128.mp3', genre: 'Jazz' },
  { name: 'Sunshine Live', url: 'https://stream.sunshine-live.de/live/mp3-192/stream.sunshine-live.de/', genre: 'Electronic' },
  { name: 'Radio BOB!', url: 'https://streams.radiobob.de/bob-live/mp3-192/mediaplayer', genre: 'Rock' },
  { name: 'Deutschlandfunk', url: 'https://st01.dlf.de/dlf/01/128/mp3/stream.mp3', genre: 'News/Culture' },
];
const BUILT_IN_URLS = new Set(RADIO_PRESETS.map((p) => p.url));

// Built-in stations hidden for the whole instance: a JSON array of their URLs
const HIDDEN_KEY = 'radio_hidden_presets';

/** name, url, genre of a station from a request body: trimmed, length-limited, URL http(s) and public. */
export async function parseStationBody(body: any): Promise<{ name: string; url: string; genre: string | null }> {
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const name = str(body?.name), url = str(body?.url), genre = str(body?.genre);
  if (!name || !url) throw new AppError(400, 'name and url are required');
  if (name.length > 100 || genre.length > 100 || url.length > 2000) throw new AppError(400, 'name or genre longer than 100 characters, or url longer than 2000');
  // C4: Validate radio station URL
  const urlCheck = await validateUrl(url, { allowedProtocols: ['http:', 'https:'] });
  if (!urlCheck.valid) throw new AppError(400, `Invalid URL: ${urlCheck.error}`);
  return { name, url, genre: genre || null };
}

/** Puts a station into the library unless its URL is already there or built in (a station added on one server). */
export async function addToLibrary(prisma: PrismaClient, s: { name: string; url: string; genre: string | null; imageUrl?: string | null }): Promise<void> {
  if (BUILT_IN_URLS.has(s.url)) return;
  await prisma.radioLibraryStation.upsert({ where: { url: s.url }, update: {}, create: { name: s.name, url: s.url, genre: s.genre, imageUrl: s.imageUrl ?? null } });
}

async function hiddenUrls(prisma: PrismaClient): Promise<string[]> {
  const row = await prisma.appSetting.findUnique({ where: { key: HIDDEN_KEY } });
  try { return row ? JSON.parse(row.value) : []; } catch { return []; }
}

function stationId(req: Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) throw new AppError(400, 'Invalid id');
  return id;
}

async function urlTaken(prisma: PrismaClient, url: string, exceptId?: number): Promise<boolean> {
  if (BUILT_IN_URLS.has(url)) return true;
  const row = await prisma.radioLibraryStation.findUnique({ where: { url }, select: { id: true } });
  return !!row && row.id !== exceptId;
}

// GET / — built-in stations (with their hidden flag), then the own ones
radioLibraryRoutes.get('/', async (req: Request, res: Response, next) => {
  try {
    const prisma: PrismaClient = req.app.locals.prisma;
    const hidden = new Set(await hiddenUrls(prisma));
    const own = await prisma.radioLibraryStation.findMany({ orderBy: { name: 'asc' } });
    const entries: RadioLibraryEntry[] = [
      ...RADIO_PRESETS.map((p) => ({ id: null, name: p.name, url: p.url, genre: p.genre, builtIn: true, hidden: hidden.has(p.url) })),
      ...own.map((s) => ({ id: s.id, name: s.name, url: s.url, genre: s.genre, builtIn: false, hidden: false })),
    ];
    res.json(entries);
  } catch (err) { next(err); }
});

// POST / — an own station
radioLibraryRoutes.post('/', async (req: Request, res: Response, next) => {
  try {
    const prisma: PrismaClient = req.app.locals.prisma;
    const data = await parseStationBody(req.body);
    if (await urlTaken(prisma, data.url)) throw new AppError(409, 'A station with this URL is already in the library');
    res.status(201).json(await prisma.radioLibraryStation.create({ data }));
  } catch (err) { next(err); }
});

// PUT /hidden — hide or show a built-in station for the whole instance. Before /:id.
radioLibraryRoutes.put('/hidden', async (req: Request, res: Response, next) => {
  try {
    const prisma: PrismaClient = req.app.locals.prisma;
    const { url, hidden } = req.body ?? {};
    if (!BUILT_IN_URLS.has(url) || typeof hidden !== 'boolean') throw new AppError(400, 'url of a built-in station and hidden (true/false) are required');
    const urls = new Set(await hiddenUrls(prisma));
    if (hidden) urls.add(url); else urls.delete(url);
    const value = JSON.stringify([...urls]);
    await prisma.appSetting.upsert({ where: { key: HIDDEN_KEY }, update: { value }, create: { key: HIDDEN_KEY, value } });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// PUT /:id — edit an own station; the copies already on servers stay as they are
radioLibraryRoutes.put('/:id', async (req: Request, res: Response, next) => {
  try {
    const prisma: PrismaClient = req.app.locals.prisma;
    const id = stationId(req);
    const data = await parseStationBody(req.body);
    if (await urlTaken(prisma, data.url, id)) throw new AppError(409, 'A station with this URL is already in the library');
    const { count } = await prisma.radioLibraryStation.updateMany({ where: { id }, data });
    if (count === 0) throw new AppError(404, 'Radio station not found');
    res.json(await prisma.radioLibraryStation.findUnique({ where: { id } }));
  } catch (err) { next(err); }
});

// DELETE /:id — delete an own station; the copies already on servers stay
radioLibraryRoutes.delete('/:id', async (req: Request, res: Response, next) => {
  try {
    const prisma: PrismaClient = req.app.locals.prisma;
    const { count } = await prisma.radioLibraryStation.deleteMany({ where: { id: stationId(req) } });
    if (count === 0) throw new AppError(404, 'Radio station not found');
    res.json({ success: true });
  } catch (err) { next(err); }
});
