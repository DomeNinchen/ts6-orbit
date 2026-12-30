import { Router, Request, Response } from 'express';
import { requirePermission } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { downloadYouTube, searchYouTube, getYouTubeUrlInfo } from '../voice/audio/youtube.js';
import { scanMusicLibrary, getAudioDuration } from '../voice/audio/music-library-scan.js';
import { createMediaDirs, MUSIC_DIR, AUDIO_DIR, VIDEO_DIR, AUDIO_EXTENSIONS, VIDEO_EXTENSIONS } from '../voice/audio/media-dirs.js';
import multer from 'multer';
import { MUSIC_UPLOAD_MAX_MB } from '@ts6/common';
import { allowSlowBody } from '../middleware/request-timeout.js';
import path from 'path';
import fs from 'fs';
import { randomUUID } from 'crypto';

createMediaDirs();

const ALL_EXTENSIONS = Array.from(new Set([...AUDIO_EXTENSIONS, ...VIDEO_EXTENSIONS]));
const MAX_FILE_SIZE = MUSIC_UPLOAD_MAX_MB * 1024 * 1024;

const storage = multer.diskStorage({
  // Landed in MUSIC_DIR itself; moved into music/ or video/ once the upload
  // handler knows the claimed media type (multer only guarantees req.body is
  // fully populated once parsing is done, not yet inside this callback).
  destination: (_req, _file, cb) => cb(null, MUSIC_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${randomUUID()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
  // Browsers send multipart filenames as UTF-8, whereas busboy defaults to
  // latin1 when decoding header parameters.
  defParamCharset: 'utf8',
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALL_EXTENSIONS.includes(ext)) {
      cb(null, true);
    } else {
      cb(new AppError(400, `Unsupported file type: ${ext}`));
    }
  },
});

export const musicLibraryRoutes: Router = Router({ mergeParams: true });

// Already scoped to the right server by the requireServerAccess middleware
// this router is mounted behind (see app.ts) - just need to widen who's
// allowed through at all.
musicLibraryRoutes.use(requirePermission('music.manage'));

// GET /songs — List songs for this server, optionally filtered to one media type
musicLibraryRoutes.get('/songs', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = Number.parseInt(req.params.configId as string);
    const mediaType = req.query.mediaType === 'audio' || req.query.mediaType === 'video' ? req.query.mediaType : undefined;
    const songs = await prisma.song.findMany({
      where: { serverConfigId: configId, ...(mediaType ? { mediaType } : {}) },
      orderBy: { createdAt: 'desc' },
    });
    res.json(songs);
  } catch (err) { next(err); }
});

// POST /scan — Scan MUSIC_DIR for audio files not yet in the library (e.g.
// dropped in directly, or a volume shared with another app) and add them.
musicLibraryRoutes.post('/scan', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = Number.parseInt(req.params.configId as string);
    const result = await scanMusicLibrary(prisma, configId, { recoverYouTubeTitles: true });
    res.json(result);
  } catch (err) { next(err); }
});

// POST /upload — Upload an audio or video file. `mediaType` (audio|video, a
// regular form field alongside `file`) picks the destination folder and
// resolves the .webm ambiguity between the two extension lists; defaults to
// audio for older frontends that don't send it yet.
// A 500 MB video from a slow line needs longer than the default five minutes; the caller is authenticated by now.
musicLibraryRoutes.post('/upload', (req, _res, next) => { allowSlowBody(req); next(); }, upload.single('file'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = Number.parseInt(req.params.configId as string);
    const file = req.file;
    if (!file) throw new AppError(400, 'No file uploaded');

    const mediaType: 'audio' | 'video' = req.body.mediaType === 'video' ? 'video' : 'audio';
    const ext = path.extname(file.originalname).toLowerCase();
    const allowedForType = mediaType === 'video' ? VIDEO_EXTENSIONS : AUDIO_EXTENSIONS;
    if (!allowedForType.includes(ext)) {
      fs.unlinkSync(file.path);
      throw new AppError(400, `${ext} is not a supported ${mediaType} file type`);
    }

    // Move out of the MUSIC_DIR landing spot into music/ or video/.
    const destDir = mediaType === 'video' ? VIDEO_DIR : AUDIO_DIR;
    const finalPath = path.join(destDir, path.basename(file.path));
    fs.renameSync(file.path, finalPath);

    // Extract duration via ffprobe (works for both audio and video containers)
    let duration: number | null = null;
    try {
      duration = await getAudioDuration(finalPath);
    } catch { /* ignore duration extraction failure */ }

    // Parse title/artist from filename
    const baseName = path.basename(file.originalname, path.extname(file.originalname));
    let title = baseName;
    let artist: string | null = null;
    const dashIdx = baseName.indexOf(' - ');
    if (dashIdx > 0) {
      artist = baseName.substring(0, dashIdx).trim();
      title = baseName.substring(dashIdx + 3).trim();
    }

    const song = await prisma.song.create({
      data: {
        title,
        artist,
        duration,
        filePath: finalPath,
        source: 'local',
        mediaType,
        fileSize: file.size,
        serverConfigId: configId,
      },
    });

    res.status(201).json(song);
  } catch (err) { next(err); }
});

// DELETE /songs/:id — Delete song
musicLibraryRoutes.delete('/songs/:id', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const id = Number.parseInt(req.params.id as string);
    // Only a song of the server in the URL - the access check upstream was for that one
    const song = await prisma.song.findFirst({ where: { id, serverConfigId: Number.parseInt(req.params.configId as string) } });
    if (!song) throw new AppError(404, 'Song not found');

    await prisma.song.delete({ where: { id } });

    // Remove the file unless another song still plays it: a YouTube download is stored once per
    // video and shared by every server's library entry for it
    const stillUsed = await prisma.song.count({ where: { filePath: song.filePath } });
    try {
      if (stillUsed === 0 && fs.existsSync(song.filePath)) {
        fs.unlinkSync(song.filePath);
      }
    } catch { /* ignore file deletion failure */ }
    if (stillUsed === 0) await prisma.audioLoudness.deleteMany({ where: { key: song.filePath } });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /youtube/search — Search YouTube
musicLibraryRoutes.post('/youtube/search', async (req: Request, res: Response, next) => {
  try {
    const { query } = req.body;
    if (!query) throw new AppError(400, 'query is required');
    const results = await searchYouTube(query, 10);
    res.json(results);
  } catch (err) { next(err); }
});

// POST /youtube/download — Download from YouTube
musicLibraryRoutes.post('/youtube/download', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = Number.parseInt(req.params.configId as string);
    const { url } = req.body;
    if (!url) throw new AppError(400, 'url is required');

    const { filePath, info } = await downloadYouTube(url, MUSIC_DIR);
    const fileStats = fs.statSync(filePath);

    // Check if song already exists for this server (by sourceUrl)
    const existing = await prisma.song.findFirst({
      where: { sourceUrl: url, serverConfigId: configId },
    });
    if (existing) {
      return res.json(existing);
    }

    const song = await prisma.song.create({
      data: {
        title: info.title,
        artist: info.artist,
        duration: info.duration,
        filePath,
        source: 'youtube',
        sourceUrl: url,
        channelId: info.channelId,
        channelHandle: info.channelHandle,
        fileSize: fileStats.size,
        serverConfigId: configId,
      },
    });

    res.status(201).json(song);
  } catch (err) { next(err); }
});

// POST /youtube/info — Get info about a YouTube URL (video or playlist)
musicLibraryRoutes.post('/youtube/info', async (req: Request, res: Response, next) => {
  try {
    const { url } = req.body;
    if (!url) throw new AppError(400, 'url is required');
    const info = await getYouTubeUrlInfo(url);
    res.json(info);
  } catch (err) { next(err); }
});

// POST /youtube/download-batch — Download multiple YouTube videos
musicLibraryRoutes.post('/youtube/download-batch', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const configId = Number.parseInt(req.params.configId as string);
    const { urls } = req.body;
    if (!Array.isArray(urls) || urls.length === 0) throw new AppError(400, 'urls array is required');

    const results: any[] = [];
    const errors: string[] = [];

    for (const url of urls) {
      try {
        // Check if already downloaded
        const existing = await prisma.song.findFirst({
          where: { sourceUrl: url, serverConfigId: configId },
        });
        if (existing) {
          results.push(existing);
          continue;
        }

        const { filePath, info } = await downloadYouTube(url, MUSIC_DIR);
        const fileStats = fs.statSync(filePath);

        const song = await prisma.song.create({
          data: {
            title: info.title,
            artist: info.artist,
            duration: info.duration,
            filePath,
            source: 'youtube',
            sourceUrl: url,
            channelId: info.channelId,
            channelHandle: info.channelHandle,
            fileSize: fileStats.size,
            serverConfigId: configId,
          },
        });
        results.push(song);
      } catch (err: any) {
        errors.push(`${url}: ${err.message}`);
      }
    }

    res.json({ results, errors, total: urls.length, downloaded: results.length });
  } catch (err) { next(err); }
});
