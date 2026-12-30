import { Router, Request, Response } from 'express';
import { requirePermission } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { IdentityRaiseError, type VoiceBotManager } from '../voice/voice-bot-manager.js';
import { botNotConnected, VideoStreamLimitError, type VoiceBot } from '../voice/voice-bot.js';
import { parseIdentityImport } from '../voice/tslib/index.js';
import type { Requester } from '../voice/playlist/queue.js';
import { downloadYouTube, liveOrDownloadedItem } from '../voice/audio/youtube.js';
import { playerWidgetToken } from './widget-public.routes.js';
import { MUSIC_DIR } from '../voice/audio/media-dirs.js';
import { loadBlocklist, songFacts, stationFacts } from '../voice/music-blocklist.js';
import { allowedVideoSource } from '../voice/music-requests.js';
import { saveMusicRequest } from '../voice/music-request-history.js';
import { DESCRIPTION_PLACEHOLDERS } from '../voice/description-template.js';
import { getStreamDefaults } from '../utils/stream-defaults.js';
import { LOUDNESS_TARGET_MIN, LOUDNESS_TARGET_MAX } from '../voice/audio/loudness.js';
import { mayUseMusicBot } from '../utils/vs-access.js';
import { CLIENT_PLATFORMS, REQUEST_LIMIT_COUNT_MAX, REQUEST_LIMIT_MINUTES_MAX, type ClientPlatform, type MusicBotTemplate, type ServerTemplateFile } from '@ts6/common';
import { validateUrl, ssrfSafeAxiosOptions } from '../utils/url-validator.js';
import axios from 'axios';
import multer from 'multer';
import { nextMinor } from '../utils/template-package.js';
import { withAvatars } from '../utils/user-avatar.js';
import type { PrismaClient } from '../generated/prisma/client.js';

// The real limit is the TS server's own i_client_max_avatar_filesize
// permission (server-configurable, no fixed official value) - enforced
// there for real, surfaced back as a warning if a file exceeds it. This is
// just a generous technical ceiling to stop absurdly large uploads, not a
// guess at what TS servers actually allow.
const MAX_AVATAR_SIZE = 10 * 1024 * 1024; // 10MB
const AVATAR_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AVATAR_SIZE },
  fileFilter: (_req, file, cb) => {
    if (AVATAR_MIME_TYPES.includes(file.mimetype)) cb(null, true);
    else cb(new AppError(400, `Unsupported image type: ${file.mimetype}`));
  },
});

export const musicBotRoutes: Router = Router();

// admin: unrestricted. bot-operator/music-operator: restricted to bots on
// servers they've been granted access to, enforced below via the ':id'
// param handler so every /:id/... route in this file (there are ~40) gets
// the check automatically instead of needing it copy-pasted into each one.
musicBotRoutes.use(requirePermission('music.manage'));

musicBotRoutes.param('id', async (req: Request, res: Response, next, idParam) => {
  try {
    if (req.user!.role === 'admin') return next();
    const id = Number.parseInt(idParam);
    if (Number.isNaN(id)) return next(new AppError(400, 'Invalid bot id'));
    const prisma = req.app.locals.prisma;
    const bot = await prisma.musicBot.findUnique({ where: { id }, select: { serverConfigId: true, voicePort: true } });
    if (!bot) return next(new AppError(404, 'Music bot not found'));
    // The grant has to cover the virtual server the bot's voice port belongs to (utils/vs-access.ts).
    if (!(await mayUseMusicBot(prisma, req.app.locals.connectionPool, req.user!.id, bot))) {
      return next(new AppError(403, 'No access to this server'));
    }
    next();
  } catch (err) { next(err); }
});

/** Prisma filter for a song or radio station a non-admin may hand a bot: one from a server connection
 * they have access to (the play dialog can pick another server's library). Anything else is answered
 * like an unknown id. */
function onCallersServers(req: Request) {
  return req.user!.role === 'admin' ? {} : { serverConfig: { userAccess: { some: { userId: req.user!.id } } } };
}

/** The web user who adds a track - their turn in a fair queue. */
const webRequester = (req: Request): Requester => ({ key: `web:${req.user!.id}`, name: req.user!.username });
/** The account behind a track, by the key only: a TeamSpeak client may have any name. */
const webUserId = (requester?: Requester) => (requester?.key.startsWith('web:') ? Number(requester.key.slice(4)) : null);

// GET / — List all music bots
musicBotRoutes.get('/', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const candidates = await prisma.musicBot.findMany({
      where: req.user!.role === 'admin' ? undefined : {
        serverConfig: { userAccess: { some: { userId: req.user!.id } } },
      },
      include: { serverConfig: { select: { id: true, name: true, host: true } } },
      orderBy: { id: 'asc' },
    });
    const dbBots = [];
    for (const b of candidates) {
      if (req.user!.role === 'admin' || await mayUseMusicBot(prisma, req.app.locals.connectionPool, req.user!.id, b)) dbBots.push(b);
    }

    const runtimeInfo = manager.listBots();
    const runtimeMap = new Map(runtimeInfo.map((b: any) => [b.id, b]));

    res.json(dbBots.map((b: any) => {
      const runtime = runtimeMap.get(b.id);
      return {
        id: b.id,
        name: b.name,
        serverConfigId: b.serverConfigId,
        serverConfig: b.serverConfig,
        nickname: b.nickname,
        defaultChannel: b.defaultChannel,
        voicePort: b.voicePort,
        volume: b.volume,
        autoStart: b.autoStart,
        descriptionTemplate: b.descriptionTemplate,
        autoplayMode: b.autoplayMode,
        autoplaySongId: b.autoplaySongId,
        autoplayRadioStationId: b.autoplayRadioStationId,
        idlePauseMinutes: b.idlePauseMinutes,
        voteSkipEnabled: b.voteSkipEnabled,
        voteSkipPercent: b.voteSkipPercent,
        voteSkipMinVotes: b.voteSkipMinVotes,
        voteSkipHint: b.voteSkipHint,
        fairQueue: b.fairQueue,
        keepReconnecting: b.keepReconnecting,
        normalizeLoudness: b.normalizeLoudness,
        loudnessTargetLufs: b.loudnessTargetLufs,
        clientPlatform: b.clientPlatform,
        requestLimitCount: b.requestLimitCount,
        requestLimitMinutes: b.requestLimitMinutes,
        requestQueueMax: b.requestQueueMax,
        requestExemptGroups: b.requestExemptGroups,
        hasAvatar: b.avatarData != null,
        uid: manager.getIdentityUid(b.id),
        securityLevel: manager.getIdentityLevel(b.id),
        status: runtime?.status ?? 'stopped',
        connection: runtime?.connection ?? null,
        nowPlaying: runtime?.nowPlaying ?? null,
        createdAt: b.createdAt,
      };
    }));
  } catch (err) { next(err); }
});

// GET /description-placeholders — reference list for the template field's cheat-sheet
musicBotRoutes.get('/description-placeholders', async (_req: Request, res: Response) => {
  res.json(DESCRIPTION_PLACEHOLDERS);
});

// GET /loudness-status — progress of measuring the library and radio stations in the background
musicBotRoutes.get('/loudness-status', async (req: Request, res: Response) => {
  const manager: VoiceBotManager = req.app.locals.voiceBotManager;
  res.json(manager.loudnessBackfill.getStatus());
});

/** The settings a copy (#545) or a template (#556) takes from a bot: no identity, passwords, default channel, exempt groups (they belong to one
 * virtual server), playlists or station id. */
const SETTING_KEYS = ['nickname', 'volume', 'descriptionTemplate', 'autoplayMode', 'autoplaySongId', 'idlePauseMinutes', 'voteSkipEnabled', 'voteSkipPercent',
  'voteSkipMinVotes', 'voteSkipHint', 'fairQueue', 'keepReconnecting', 'normalizeLoudness', 'loudnessTargetLufs', 'clientPlatform',
  'requestLimitCount', 'requestLimitMinutes', 'requestQueueMax'] as const;
type BotSettings = Record<(typeof SETTING_KEYS)[number], any>;
const settingsOf = (bot: any): BotSettings => Object.fromEntries(SETTING_KEYS.map((k) => [k, bot[k] ?? null])) as BotSettings;
const avatarOf = (bot: any) => (bot.avatarData ? { data: new Uint8Array(bot.avatarData), mimeType: bot.avatarMimeType || 'image/png' } : undefined);

/** The target connection's station with this URL, added there when it has none (#553). */
async function stationOnTarget(prisma: any, station: { name: string; url: string; genre: string | null; imageUrl: string | null } | null, serverConfigId: number): Promise<number | undefined> {
  if (!station) return undefined;
  const onTarget = await prisma.radioStation.findFirst({ where: { serverConfigId, url: station.url } })
    ?? await prisma.radioStation.create({ data: { name: station.name, url: station.url, genre: station.genre, imageUrl: station.imageUrl, serverConfigId } });
  return onTarget.id;
}

/** A new bot (new identity, autoStart off) from copied or template settings. */
async function createFromSettings(req: Request, settings: BotSettings, avatar: ReturnType<typeof avatarOf>, target: {
  name: string; serverConfigId: number; voicePort: number; autoplayRadioStationId?: number; serverPassword?: string; channelPassword?: string; defaultChannel?: string;
  requestExemptGroups?: string;
}) {
  const manager: VoiceBotManager = req.app.locals.voiceBotManager;
  // A song deleted since then: no autoplay song (the bot then starts idle, like after SetNull).
  const song = settings.autoplaySongId ? await req.app.locals.prisma.song.findUnique({ where: { id: settings.autoplaySongId }, select: { id: true } }) : null;
  const result = await manager.createBot({
    ...target,
    nickname: settings.nickname,
    volume: settings.volume,
    autoStart: false,
    descriptionTemplate: settings.descriptionTemplate ?? undefined,
    autoplayMode: settings.autoplayMode,
    autoplaySongId: song?.id,
    idlePauseMinutes: settings.idlePauseMinutes,
    voteSkipEnabled: settings.voteSkipEnabled,
    voteSkipPercent: settings.voteSkipPercent,
    voteSkipMinVotes: settings.voteSkipMinVotes,
    voteSkipHint: settings.voteSkipHint,
    fairQueue: settings.fairQueue,
    keepReconnecting: settings.keepReconnecting,
    normalizeLoudness: settings.normalizeLoudness,
    loudnessTargetLufs: settings.loudnessTargetLufs,
    clientPlatform: settings.clientPlatform as ClientPlatform,
    // Undefined in a template saved before these existed: the defaults
    requestLimitCount: settings.requestLimitCount,
    requestLimitMinutes: settings.requestLimitMinutes,
    requestQueueMax: settings.requestQueueMax,
    avatar,
  });
  if (settings.normalizeLoudness) manager.loudnessBackfill.start();
  return result;
}

// --- Template library for music bots (#556) ---------------------------------------------------------------
// One library for the whole instance (table UserTemplate, kind 'musicBot'). A template is a bot's settings, its avatar
// and its autoplay station (by URL); never identity, passwords, default channel or playlists. Everything is music.manage
// (router-wide); saving needs access to the bot, deploying access to the target virtual server; replace/delete is for the
// creator or an admin. Before /:id so "templates" is never read as a bot id.

type MusicTemplateFile = MusicBotTemplate & { settings: BotSettings };
const TEMPLATE_LIST = { id: true, name: true, description: true, version: true, createdById: true, createdByName: true, createdAt: true, updatedAt: true } as const;

async function musicTemplate(req: Request, raw: unknown, own: boolean) {
  const id = Number(raw);
  const row = Number.isInteger(id) ? await req.app.locals.prisma.userTemplate.findUnique({ where: { id } }) : null;
  if (!row || row.kind !== 'musicBot') throw new AppError(404, 'Template not found');
  if (own && req.user!.role !== 'admin' && row.createdById !== req.user!.id) throw new AppError(403, 'Only its creator or an admin may change this template');
  return row;
}

/** A target the caller may use: an existing connection and, for a non-admin, a virtual server of their grant. */
async function usableTarget(req: Request, serverConfigId: unknown, voicePort: unknown) {
  const target = { serverConfigId: Number(serverConfigId), voicePort: Number(voicePort) };
  if (!Number.isInteger(target.serverConfigId) || !Number.isInteger(target.voicePort) || target.voicePort < 1 || target.voicePort > 65535) {
    throw new AppError(400, 'serverConfigId and voicePort must be whole numbers');
  }
  const prisma = req.app.locals.prisma;
  if (!(await prisma.tsServerConfig.findUnique({ where: { id: target.serverConfigId }, select: { id: true } }))) throw new AppError(404, 'Server not found');
  if (req.user!.role !== 'admin' && !(await mayUseMusicBot(prisma, req.app.locals.connectionPool, req.user!.id, target))) {
    throw new AppError(403, 'No access to this virtual server');
  }
  return target;
}

/** A new, independent bot from a saved one (also from a package, #714). */
export async function deployMusicBot(req: Request, file: MusicBotTemplate, target: { name: string; serverConfigId: number; voicePort: number }): Promise<{ id: number }> {
  const avatar = file.avatar ? { data: new Uint8Array(Buffer.from(file.avatar.base64, 'base64')), mimeType: file.avatar.mimeType } : undefined;
  return createFromSettings(req, file.settings as BotSettings, avatar, { ...target, autoplayRadioStationId: await stationOnTarget(req.app.locals.prisma, file.station, target.serverConfigId) });
}

/** What the form for a new bot sends, as a saved one. */
export async function musicBotFromForm(prisma: PrismaClient, form: Record<string, unknown>): Promise<{ name: string } & MusicBotTemplate> {
  const name = typeof form?.name === 'string' ? form.name.trim() : '';
  if (!name) throw new AppError(400, 'name is required');
  const stationId = Number(form.autoplayRadioStationId);
  const station = Number.isInteger(stationId) && stationId > 0
    ? await prisma.radioStation.findUnique({ where: { id: stationId }, select: { name: true, url: true, genre: true, imageUrl: true } }) : null;
  const bot = { name, settings: settingsOf({ ...form, nickname: form.nickname || name }), station, avatar: null };
  // With its name: a deploy may bring several new ones.
  try { checkMusicBot(bot); } catch (err) { throw err instanceof AppError ? new AppError(err.statusCode, `Music bot "${name}": ${err.message}`, err.details, err.code) : err; }
  return bot;
}

/** For bots of a file from outside: refuses settings the form would refuse, and drops the song, a number of the manager the file comes from. */
export function readForeignMusicBots(bots: ServerTemplateFile['musicBots']): void {
  for (const { settings } of bots ?? []) settings.autoplaySongId = null;
  checkMusicBots(bots);
}

type NamedMusicBot = NonNullable<ServerTemplateFile['musicBots']>[number];

/** Refuses what the form of a music bot would refuse. */
function checkMusicBot({ settings: s, avatar }: NamedMusicBot): void {
  requireNickname(s.nickname);
  if (s.volume != null && (!Number.isInteger(s.volume) || (s.volume as number) < 0 || (s.volume as number) > 100)) throw new AppError(400, 'volume must be a whole number between 0 and 100');
  if (s.descriptionTemplate != null && typeof s.descriptionTemplate !== 'string') throw new AppError(400, 'descriptionTemplate must be a text');
  if (s.autoplayMode != null && !['none', 'song', 'radio'].includes(s.autoplayMode as string)) throw new AppError(400, 'autoplayMode must be none, song or radio');
  if (s.idlePauseMinutes != null) requireIdlePauseMinutes(s.idlePauseMinutes);
  requireVoteSkip(s.voteSkipEnabled, s.voteSkipPercent, s.voteSkipMinVotes, s.voteSkipHint);
  for (const key of ['fairQueue', 'keepReconnecting']) if (s[key] != null && typeof s[key] !== 'boolean') throw new AppError(400, `${key} must be true or false`);
  requireLoudness(s.normalizeLoudness, s.loudnessTargetLufs);
  requireRequestLimits(s.requestLimitCount, s.requestLimitMinutes, s.requestQueueMax, undefined);
  if (s.clientPlatform != null && !(CLIENT_PLATFORMS as readonly unknown[]).includes(s.clientPlatform)) throw new AppError(400, `clientPlatform must be one of: ${CLIENT_PLATFORMS.join(', ')}`);
  if (avatar && !AVATAR_MIME_TYPES.includes(avatar.mimeType)) throw new AppError(400, `Unsupported image type: ${avatar.mimeType}`);
}

function checkMusicBots(bots: ServerTemplateFile['musicBots']): void {
  for (const bot of bots ?? []) {
    try { checkMusicBot(bot); } catch (err) {
      throw new AppError(400, `The music bot "${bot.name}" is not valid`, (err as Error).message, 'TEMPLATE_INVALID');
    }
  }
}

musicBotRoutes.get('/templates', async (req: Request, res: Response, next) => {
  try {
    const { prisma } = req.app.locals;
    const entries = await prisma.userTemplate.findMany({ where: { kind: 'musicBot' }, orderBy: { name: 'asc' }, select: TEMPLATE_LIST });
    res.json(await withAvatars(prisma, entries, (e: { createdById: number | null }) => ({ id: e.createdById })));
  } catch (err) { next(err); }
});

// Save a bot: { botId, name, description?, replaceId? }. Replacing raises the minor version.
musicBotRoutes.post('/templates', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const { botId, name, description, replaceId } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim()) throw new AppError(400, 'A name is required');
    if (description !== undefined && description !== null && typeof description !== 'string') throw new AppError(400, 'description must be a text');
    const bot = Number.isInteger(botId) ? await prisma.musicBot.findUnique({ where: { id: botId } }) : null;
    if (!bot) throw new AppError(404, 'Music bot not found');
    await usableTarget(req, bot.serverConfigId, bot.voicePort);
    const replace = replaceId === undefined ? null : await musicTemplate(req, replaceId, true);
    const station = bot.autoplayRadioStationId ? await prisma.radioStation.findUnique({ where: { id: bot.autoplayRadioStationId } }) : null;
    const file: MusicTemplateFile = {
      settings: settingsOf(bot),
      station: station && { name: station.name, url: station.url, genre: station.genre, imageUrl: station.imageUrl },
      avatar: bot.avatarData ? { mimeType: bot.avatarMimeType || 'image/png', base64: Buffer.from(bot.avatarData).toString('base64') } : null,
    };
    const version = replace ? nextMinor(replace.version) : '1.0.0';
    const data = { name: name.trim().slice(0, 100), description: description?.trim().slice(0, 2000) || null, version, file: JSON.stringify(file) };
    res.status(replace ? 200 : 201).json(replace
      ? await prisma.userTemplate.update({ where: { id: replace.id }, data, select: TEMPLATE_LIST })
      : await prisma.userTemplate.create({ data: { ...data, kind: 'musicBot', createdById: req.user!.id, createdByName: req.user!.username }, select: TEMPLATE_LIST }));
  } catch (err) { next(err); }
});

// Deploy: { name, serverConfigId, voicePort } - a new, independent bot there, like a copy onto another server (#545).
musicBotRoutes.post('/templates/:templateId/deploy', async (req: Request, res: Response, next) => {
  try {
    const row = await musicTemplate(req, req.params.templateId, false);
    const { name, serverConfigId, voicePort } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim()) throw new AppError(400, 'name is required');
    const target = await usableTarget(req, serverConfigId, voicePort);
    res.status(201).json({ id: (await deployMusicBot(req, JSON.parse(row.file), { name: name.trim(), ...target })).id });
  } catch (err) { next(err); }
});

musicBotRoutes.delete('/templates/:templateId', async (req: Request, res: Response, next) => {
  try {
    const row = await musicTemplate(req, req.params.templateId, true);
    await req.app.locals.prisma.userTemplate.delete({ where: { id: row.id } });
    res.status(204).end();
  } catch (err) { next(err); }
});

// GET /:id — Get bot details + runtime status
musicBotRoutes.get('/:id', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const id = Number.parseInt(req.params.id as string);
    const dbBot = await prisma.musicBot.findUnique({
      where: { id },
      include: { serverConfig: { select: { id: true, name: true, host: true } } },
    });
    if (!dbBot) throw new AppError(404, 'Music bot not found');

    const bot = manager.getBot(id);
    res.json({
      ...dbBot,
      identityData: undefined, // don't expose identity (it holds the private key) - only the unique ID derived from it below
      avatarData: undefined, // served separately via GET /:id/avatar
      hasAvatar: dbBot.avatarData != null,
      uid: manager.getIdentityUid(id),
      securityLevel: manager.getIdentityLevel(id),
      status: bot?.status ?? 'stopped',
      connection: manager.getConnectionInfo(id),
      nowPlaying: bot?.nowPlaying ?? null,
      playbackProgress: bot?.playbackProgress ?? null,
    });
  } catch (err) { next(err); }
});

// POST / — Create bot
musicBotRoutes.post('/', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const { name, serverConfigId, nickname, serverPassword, defaultChannel, channelPassword, voicePort, volume, autoStart, descriptionTemplate, autoplayMode, autoplaySongId, autoplayRadioStationId, idlePauseMinutes, voteSkipEnabled, voteSkipPercent, voteSkipMinVotes, voteSkipHint, fairQueue, keepReconnecting, normalizeLoudness, loudnessTargetLufs, clientPlatform, requestLimitCount, requestLimitMinutes, requestQueueMax, requestExemptGroups, identity } = req.body;
    if (!name || !serverConfigId) throw new AppError(400, 'name and serverConfigId are required');
    // #552: an imported identity, checked before anything is created; without one the bot gets a new identity
    const importedIdentity = identity != null && identity !== '' ? readIdentity(identity) : undefined;
    if (nickname != null) requireNickname(nickname);
    if (idlePauseMinutes != null) requireIdlePauseMinutes(idlePauseMinutes);
    requireVoteSkip(voteSkipEnabled, voteSkipPercent, voteSkipMinVotes, voteSkipHint);
    if (fairQueue != null && typeof fairQueue !== 'boolean') throw new AppError(400, 'fairQueue must be true or false');
    if (keepReconnecting != null && typeof keepReconnecting !== 'boolean') throw new AppError(400, 'keepReconnecting must be true or false');
    requireLoudness(normalizeLoudness, loudnessTargetLufs);
    requireRequestLimits(requestLimitCount, requestLimitMinutes, requestQueueMax, requestExemptGroups);
    if (clientPlatform != null && !CLIENT_PLATFORMS.includes(clientPlatform)) throw new AppError(400, `clientPlatform must be one of: ${CLIENT_PLATFORMS.join(", ")}`);
    // The ':id' check above cannot cover a bot that does not exist yet
    if (req.user!.role !== 'admin') {
      const target = { serverConfigId: Number.parseInt(serverConfigId), voicePort: voicePort != null ? Number.parseInt(voicePort) : 9987 }; // 9987: the schema default
      if (!(await mayUseMusicBot(req.app.locals.prisma, req.app.locals.connectionPool, req.user!.id, target))) {
        throw new AppError(403, 'No access to this server');
      }
    }

    const result = await manager.createBot({
      name,
      serverConfigId: Number.parseInt(serverConfigId),
      nickname,
      serverPassword,
      defaultChannel,
      channelPassword,
      voicePort: voicePort != null ? Number.parseInt(voicePort) : undefined,
      volume: volume != null ? Number.parseInt(volume) : undefined,
      autoStart: autoStart ?? false,
      descriptionTemplate: descriptionTemplate || undefined,
      autoplayMode: autoplayMode || undefined,
      autoplaySongId: autoplaySongId != null ? Number.parseInt(autoplaySongId) : undefined,
      autoplayRadioStationId: autoplayRadioStationId != null ? Number.parseInt(autoplayRadioStationId) : undefined,
      idlePauseMinutes: idlePauseMinutes ?? undefined,
      voteSkipEnabled: voteSkipEnabled ?? undefined,
      voteSkipPercent: voteSkipPercent ?? undefined,
      voteSkipMinVotes: voteSkipMinVotes ?? undefined,
      voteSkipHint: voteSkipHint ?? undefined,
      fairQueue: fairQueue ?? undefined,
      keepReconnecting: keepReconnecting ?? undefined,
      normalizeLoudness: normalizeLoudness ?? undefined,
      loudnessTargetLufs: loudnessTargetLufs ?? undefined,
      clientPlatform: clientPlatform ?? undefined,
      requestLimitCount: requestLimitCount ?? undefined,
      requestLimitMinutes: requestLimitMinutes ?? undefined,
      requestQueueMax: requestQueueMax ?? undefined,
      requestExemptGroups: requestExemptGroups ?? undefined,
      identity: importedIdentity,
    });
    if (normalizeLoudness) manager.loudnessBackfill.start();

    res.status(201).json(result);
  } catch (err) { next(err); }
});

// POST /:id/duplicate — An independent copy of a bot on the same or another virtual server (#545). The ':id'
// check covers the source. The copy gets a new identity, keeps settings and avatar, starts with autoStart off and
// no playlists. Passwords stay only on the same connection, the default channel only on the same virtual server.
musicBotRoutes.post('/:id/duplicate', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const src = await prisma.musicBot.findUnique({ where: { id: Number.parseInt(req.params.id as string) } });
    if (!src) throw new AppError(404, 'Music bot not found');
    const { name, serverConfigId = src.serverConfigId, voicePort = src.voicePort } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim()) throw new AppError(400, 'name is required');
    const target = await usableTarget(req, serverConfigId, voicePort);
    const sameConnection = target.serverConfigId === src.serverConfigId;
    const sameVirtualServer = sameConnection && target.voicePort === src.voicePort;

    // A radio station belongs to one connection: elsewhere take the target's station with the same URL, or add it there (#553)
    const autoplayRadioStationId = sameConnection
      ? src.autoplayRadioStationId ?? undefined
      : await stationOnTarget(prisma, src.autoplayRadioStationId ? await prisma.radioStation.findUnique({ where: { id: src.autoplayRadioStationId } }) : null, target.serverConfigId);

    const result = await createFromSettings(req, settingsOf(src), avatarOf(src), {
      name: name.trim(), ...target, autoplayRadioStationId,
      serverPassword: sameConnection ? src.serverPassword ?? undefined : undefined,
      channelPassword: sameConnection ? src.channelPassword ?? undefined : undefined,
      // Elsewhere empty: the bot joins the server's default channel
      defaultChannel: sameVirtualServer ? src.defaultChannel ?? undefined : undefined,
      requestExemptGroups: sameVirtualServer ? src.requestExemptGroups : undefined,
    });

    res.status(201).json({
      id: result.id,
      // What the dialog tells the user to set on the target
      defaultChannelCleared: !sameVirtualServer && !!src.defaultChannel,
      passwordsCleared: !sameConnection && !!(src.serverPassword || src.channelPassword),
    });
  } catch (err) { next(err); }
});

// PUT /:id — Update bot config
musicBotRoutes.put('/:id', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const id = Number.parseInt(req.params.id as string);
    const { name, nickname, serverPassword, defaultChannel, channelPassword, voicePort, volume, autoStart, descriptionTemplate, autoplayMode, autoplaySongId, autoplayRadioStationId, idlePauseMinutes, voteSkipEnabled, voteSkipPercent, voteSkipMinVotes, voteSkipHint, fairQueue, keepReconnecting, normalizeLoudness, loudnessTargetLufs, clientPlatform, requestLimitCount, requestLimitMinutes, requestQueueMax, requestExemptGroups } = req.body;
    // The dialog always sends it: an old name it did not change must not block the other settings
    if (nickname != null && nickname !== manager.getBot(id)?.currentConfig.nickname) requireNickname(nickname);
    if (idlePauseMinutes != null) requireIdlePauseMinutes(idlePauseMinutes);
    requireVoteSkip(voteSkipEnabled, voteSkipPercent, voteSkipMinVotes, voteSkipHint);
    if (fairQueue != null && typeof fairQueue !== 'boolean') throw new AppError(400, 'fairQueue must be true or false');
    if (keepReconnecting != null && typeof keepReconnecting !== 'boolean') throw new AppError(400, 'keepReconnecting must be true or false');
    requireLoudness(normalizeLoudness, loudnessTargetLufs);
    requireRequestLimits(requestLimitCount, requestLimitMinutes, requestQueueMax, requestExemptGroups);
    if (clientPlatform != null && !CLIENT_PLATFORMS.includes(clientPlatform)) throw new AppError(400, `clientPlatform must be one of: ${CLIENT_PLATFORMS.join(", ")}`);
    if (voicePort != null && req.user!.role !== 'admin') {
      // A new port can put the bot on another virtual server; the grant must cover that one too.
      const current = await prisma.musicBot.findUnique({ where: { id }, select: { serverConfigId: true } });
      if (!current || !(await mayUseMusicBot(prisma, req.app.locals.connectionPool, req.user!.id, { serverConfigId: current.serverConfigId, voicePort: Number.parseInt(voicePort) }))) {
        throw new AppError(403, 'No access to this virtual server');
      }
    }

    const dbBot = await prisma.musicBot.update({
      where: { id },
      data: {
        ...(name != null && { name }),
        ...(nickname != null && { nickname }),
        ...(serverPassword !== undefined && { serverPassword }),
        ...(defaultChannel !== undefined && { defaultChannel }),
        ...(channelPassword !== undefined && { channelPassword }),
        ...(voicePort != null && { voicePort: Number.parseInt(voicePort) }),
        ...(volume != null && { volume: Number.parseInt(volume) }),
        ...(autoStart != null && { autoStart }),
        ...(idlePauseMinutes != null && { idlePauseMinutes }),
        ...(voteSkipEnabled != null && { voteSkipEnabled }),
        ...(voteSkipPercent != null && { voteSkipPercent }),
        ...(voteSkipMinVotes != null && { voteSkipMinVotes }),
        ...(voteSkipHint != null && { voteSkipHint }),
        ...(fairQueue != null && { fairQueue }),
        ...(keepReconnecting != null && { keepReconnecting }),
        ...(normalizeLoudness != null && { normalizeLoudness }),
        ...(loudnessTargetLufs != null && { loudnessTargetLufs }),
        ...(clientPlatform != null && { clientPlatform }),
        ...(requestLimitCount != null && { requestLimitCount }),
        ...(requestLimitMinutes != null && { requestLimitMinutes }),
        ...(requestQueueMax != null && { requestQueueMax }),
        ...(requestExemptGroups != null && { requestExemptGroups }),
        ...(descriptionTemplate !== undefined && { descriptionTemplate: descriptionTemplate || null }),
        // The two ID fields are only ever meaningful together with the mode
        // that names them, so clear both whenever the mode changes away from
        // theirs instead of leaving a stale reference behind.
        ...(autoplayMode != null && {
          autoplayMode,
          autoplaySongId: autoplayMode === 'song' ? (autoplaySongId != null ? Number.parseInt(autoplaySongId) : null) : null,
          autoplayRadioStationId: autoplayMode === 'radio' ? (autoplayRadioStationId != null ? Number.parseInt(autoplayRadioStationId) : null) : null,
        }),
      },
    });

    // Update runtime config if bot is loaded
    const bot = manager.getBot(id);
    if (bot) {
      bot.updateConfig({
        ...(name != null && { name }),
        ...(nickname != null && { nickname }),
        ...(serverPassword !== undefined && { serverPassword: serverPassword || undefined }),
        ...(defaultChannel !== undefined && { defaultChannel: defaultChannel || undefined }),
        ...(channelPassword !== undefined && { channelPassword: channelPassword || undefined }),
        ...(voicePort != null && { serverPort: Number.parseInt(voicePort) }),
        ...(volume != null && { volume: Number.parseInt(volume) }),
        ...(idlePauseMinutes != null && { idlePauseMinutes }),
        ...(descriptionTemplate !== undefined && { descriptionTemplate: descriptionTemplate || undefined }),
        // Takes effect from the next track (or seek/resume), never in the middle of one
        ...(normalizeLoudness != null && { normalizeLoudness }),
        ...(loudnessTargetLufs != null && { loudnessTargetLufs }),
        // Reported on connect, so a running bot shows it after its next (re)connect
        ...(clientPlatform != null && { clientPlatform }),
      });
      // Push the new template right away instead of waiting for the next
      // song-start or the periodic refresh timer - a template change should
      // apply live, the same way avatar changes already do.
      if (descriptionTemplate !== undefined) bot.refreshDescriptionNow();
      if (fairQueue != null) bot.queue.setFair(fairQueue);
      if (keepReconnecting != null) manager.setKeepReconnecting(id, keepReconnecting);
    }
    if (normalizeLoudness) manager.loudnessBackfill.start();

    res.json({ success: true });
  } catch (err) { next(err); }
});

/** #552: an identity from the request, as a TS identity export (.ini) or its identity value. The error never
 * repeats the input: it is the private key. */
function readIdentity(text: unknown) {
  if (typeof text !== 'string') throw new AppError(400, 'identity must be text');
  try {
    return parseIdentityImport(text);
  } catch (err: any) {
    throw new AppError(400, err.message, undefined, 'INVALID_IDENTITY');
  }
}

function identityRaiseError(err: unknown): unknown {
  return err instanceof IdentityRaiseError ? new AppError(err.status, err.message) : err;
}

// PUT /:id/identity — Replace the bot's TeamSpeak identity with an imported one (#552). Only the unique ID
// and security level come back; the private key never leaves the backend.
musicBotRoutes.put('/:id/identity', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const id = Number.parseInt(req.params.id as string);
    if (!manager.getBot(id)) throw new AppError(404, 'Music bot not found');
    const identity = readIdentity(req.body?.identity);
    await manager.replaceIdentity(id, identity);
    res.json({ uid: manager.getIdentityUid(id), securityLevel: manager.getIdentityLevel(id) });
  } catch (err) { next(identityRaiseError(err)); }
});

// GET /:id/identity/raise — Progress of raising the security level by hand (#552)
musicBotRoutes.get('/:id/identity/raise', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const id = Number.parseInt(req.params.id as string);
    if (!manager.getBot(id)) throw new AppError(404, 'Music bot not found');
    res.json(manager.getIdentityRaiseStatus(id));
  } catch (err) { next(err); }
});

// POST /:id/identity/raise — Start raising the security level to targetLevel (#552); only ever started by a user
musicBotRoutes.post('/:id/identity/raise', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const id = Number.parseInt(req.params.id as string);
    if (!manager.getBot(id)) throw new AppError(404, 'Music bot not found');
    res.status(202).json(manager.startIdentityRaise(id, Number(req.body?.targetLevel)));
  } catch (err) { next(identityRaiseError(err)); }
});

// DELETE /:id/identity/raise — Cancel it; the best level reached so far stays saved
musicBotRoutes.delete('/:id/identity/raise', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const id = Number.parseInt(req.params.id as string);
    if (!manager.getBot(id)) throw new AppError(404, 'Music bot not found');
    res.json(await manager.cancelIdentityRaise(id));
  } catch (err) { next(err); }
});

// POST /:id/avatar — Upload (or replace) this bot's TS3 avatar
musicBotRoutes.post('/:id/avatar', avatarUpload.single('file'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const id = Number.parseInt(req.params.id as string);
    if (!req.file) throw new AppError(400, 'file is required');

    const dbBot = await prisma.musicBot.findUnique({ where: { id } });
    if (!dbBot) throw new AppError(404, 'Music bot not found');

    await prisma.musicBot.update({
      where: { id },
      data: { avatarData: req.file.buffer, avatarMimeType: req.file.mimetype },
    });

    const bot = manager.getBot(id);
    let warning: string | undefined;
    if (bot) {
      // The image is saved either way and will be retried on the bot's next
      // connect - a live-push failure (e.g. exceeds the server's configured
      // i_client_max_avatar_filesize) doesn't undo the save, but is awaited
      // here so the admin actually sees it instead of only the server log.
      try {
        await bot.uploadAvatarNow(req.file.buffer, req.file.mimetype);
      } catch (err: any) {
        console.error(`[music-bots.routes] Avatar upload to bot ${id} failed: ${err.message}`);
        warning = `Saved, but TeamSpeak rejected the live upload: ${err.message}`;
      }
    }

    res.json({ success: true, ...(warning && { warning }) });
  } catch (err) { next(err); }
});

// GET /:id/avatar — Serve the stored avatar image
musicBotRoutes.get('/:id/avatar', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const id = Number.parseInt(req.params.id as string);
    const dbBot = await prisma.musicBot.findUnique({ where: { id }, select: { avatarData: true, avatarMimeType: true } });
    if (!dbBot?.avatarData) throw new AppError(404, 'No avatar set');
    res.setHeader('Content-Type', dbBot.avatarMimeType || 'image/png');
    res.send(Buffer.from(dbBot.avatarData));
  } catch (err) { next(err); }
});

// DELETE /:id/avatar — Remove this bot's TS3 avatar
musicBotRoutes.delete('/:id/avatar', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const id = Number.parseInt(req.params.id as string);

    await prisma.musicBot.update({ where: { id }, data: { avatarData: null, avatarMimeType: null } });

    const bot = manager.getBot(id);
    if (bot) bot.removeAvatarNow();

    res.json({ success: true });
  } catch (err) { next(err); }
});

// DELETE /:id — Delete bot
musicBotRoutes.delete('/:id', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const id = Number.parseInt(req.params.id as string);
    await manager.removeBot(id);
    res.json({ success: true });
  } catch (err) { next(err); }
});

/** A failed connect carries the server's own explanation in its message ("...
 * you are banned (flood prevention, ...)", "Connection timeout", ...). Hand
 * that on - with the kind, for the UI to word it - instead of the anonymous
 * 500 an unhandled Error turns into. */
function connectFailure(err: any, manager: VoiceBotManager, id: number): Error {
  if (err instanceof AppError) return err;
  return new AppError(502, err?.message || 'Connecting to the TeamSpeak server failed', undefined, manager.getBot(id)?.failureKind ?? 'other');
}

/** What TeamSpeak accepts as a nickname, measured on TS6 beta15 (#675): 3 to 30 characters, spaces around it not counted.
 * Anything else is only refused at the next connect, which can be long after it was saved. */
function requireNickname(value: unknown): void {
  const length = typeof value === 'string' ? [...value.trim()].length : 0;
  if (length < 3 || length > 30) throw new AppError(400, `The nickname must be 3 to 30 characters long (it has ${length})`, undefined, 'INVALID_NICKNAME');
}

/** The "pause when alone" time: whole minutes, 0 (never) up to a day. */
function requireIdlePauseMinutes(value: unknown): void {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 1440) {
    throw new AppError(400, 'idlePauseMinutes must be a whole number between 0 (never) and 1440');
  }
}

/** Vote-skip settings, each optional: an on/off switch, "more than X %" (0-100) and at least N votes (1-100). */
function requireVoteSkip(enabled: unknown, percent: unknown, minVotes: unknown, hint?: unknown): void {
  if (enabled != null && typeof enabled !== 'boolean') throw new AppError(400, 'voteSkipEnabled must be true or false');
  if (hint != null && typeof hint !== 'boolean') throw new AppError(400, 'voteSkipHint must be true or false');
  if (percent != null && (!Number.isInteger(percent) || (percent as number) < 0 || (percent as number) > 100)) {
    throw new AppError(400, 'voteSkipPercent must be a whole number between 0 and 100');
  }
  if (minVotes != null && (!Number.isInteger(minVotes) || (minVotes as number) < 1 || (minVotes as number) > 100)) {
    throw new AppError(400, 'voteSkipMinVotes must be a whole number between 1 and 100');
  }
}

/** Request limits (#704), each optional: 0 = no limit; the exempt groups as comma-separated server group IDs. */
function requireRequestLimits(count: unknown, minutes: unknown, queueMax: unknown, exemptGroups: unknown): void {
  const inRange = (v: unknown, min: number, max: number) => v == null || (Number.isInteger(v) && (v as number) >= min && (v as number) <= max);
  if (!inRange(count, 0, REQUEST_LIMIT_COUNT_MAX)) throw new AppError(400, `requestLimitCount must be a whole number between 0 (no limit) and ${REQUEST_LIMIT_COUNT_MAX}`);
  if (!inRange(minutes, 1, REQUEST_LIMIT_MINUTES_MAX)) throw new AppError(400, `requestLimitMinutes must be a whole number between 1 and ${REQUEST_LIMIT_MINUTES_MAX}`);
  if (!inRange(queueMax, 0, REQUEST_LIMIT_COUNT_MAX)) throw new AppError(400, `requestQueueMax must be a whole number between 0 (no limit) and ${REQUEST_LIMIT_COUNT_MAX}`);
  if (exemptGroups != null && (typeof exemptGroups !== 'string' || !/^(?:\d+(?:,\d+)*)?$/.test(exemptGroups))) {
    throw new AppError(400, 'requestExemptGroups must be a comma-separated list of server group IDs');
  }
}

/** Loudness settings, each optional: an on/off switch and the target in LUFS. */
function requireLoudness(enabled: unknown, target: unknown): void {
  if (enabled != null && typeof enabled !== 'boolean') throw new AppError(400, 'normalizeLoudness must be true or false');
  if (target != null && (typeof target !== 'number' || !Number.isFinite(target) || target < LOUDNESS_TARGET_MIN || target > LOUDNESS_TARGET_MAX)) {
    throw new AppError(400, `loudnessTargetLufs must be a number between ${LOUDNESS_TARGET_MIN} and ${LOUDNESS_TARGET_MAX}`);
  }
}

// POST /:id/start — Start bot
musicBotRoutes.post('/:id/start', async (req: Request, res: Response, next) => {
  const manager: VoiceBotManager = req.app.locals.voiceBotManager;
  const id = Number.parseInt(req.params.id as string);
  try {
    await manager.startBot(id);
    res.json({ success: true });
  } catch (err) { next(connectFailure(err, manager, id)); }
});

// POST /:id/stop — Stop bot
musicBotRoutes.post('/:id/stop', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const id = Number.parseInt(req.params.id as string);
    await manager.stopBot(id);
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /:id/restart — Restart bot
musicBotRoutes.post('/:id/restart', async (req: Request, res: Response, next) => {
  const manager: VoiceBotManager = req.app.locals.voiceBotManager;
  const id = Number.parseInt(req.params.id as string);
  try {
    if (!manager.getBot(id)) throw new AppError(404, 'Music bot not found');
    await manager.restartBot(id);
    res.json({ success: true });
  } catch (err) { next(connectFailure(err, manager, id)); }
});

// === Playback Control ===

// POST /:id/play — Play a song
musicBotRoutes.post('/:id/play', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const id = Number.parseInt(req.params.id as string);
    const { songId } = req.body;
    if (!songId) throw new AppError(400, 'songId is required');

    const bot = manager.getBot(id);
    if (!bot) throw new AppError(404, 'Music bot not found');
    if (bot.status !== 'connected' && bot.status !== 'playing' && bot.status !== 'paused') {
      throw botNotConnected();
    }

    const song = await prisma.song.findFirst({ where: { id: Number.parseInt(songId), ...onCallersServers(req) } });
    if (!song) throw new AppError(404, 'Song not found');
    (await loadBlocklist(prisma, bot.currentConfig.serverConfigId)).check(songFacts(song));

    const queueItem = {
      id: String(song.id),
      title: song.title,
      artist: song.artist ?? undefined,
      duration: song.duration ?? undefined,
      filePath: song.filePath,
      source: song.source as 'local' | 'youtube' | 'url',
      sourceUrl: song.sourceUrl ?? undefined,
      requestedBy: webRequester(req),
    };

    // Insert right after whatever's currently playing (or at the front if
    // idle) and jump to it - add()+playAt(length-1) would append behind
    // anything already queued and strand it there, unreachable.
    bot.queue.insertNext(queueItem);
    await bot.play(queueItem);

    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /:id/play-url — Play a directly provided URL (e.g. from Music Requests History)
//
// `mode` decides what happens when something is already running: 'now' (the
// default, and what this endpoint always did) interrupts it, 'queue' lines the
// track up behind it. Until this existed the web interface could only ever
// interrupt, while `!play <url>` in chat quietly queued - the same action
// behaving differently depending on where it was triggered from.
musicBotRoutes.post('/:id/play-url', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const id = Number.parseInt(req.params.id as string);
    const { url, mode = 'now' } = req.body;
    if (!url) throw new AppError(400, 'url is required');
    if (mode !== 'now' && mode !== 'queue') throw new AppError(400, "mode must be 'now' or 'queue'");

    const bot = manager.getBot(id);
    if (!bot) throw new AppError(404, 'Music bot not found');
    if (bot.status !== 'connected' && bot.status !== 'playing' && bot.status !== 'paused') {
      throw botNotConnected();
    }

    const blocklist = await loadBlocklist(req.app.locals.prisma, bot.currentConfig.serverConfigId);
    const { filePath, info } = await downloadYouTube(url, MUSIC_DIR, { allowLive: true, blocklist });
    // History replays exactly what was asked for, so sourceUrl stays the given url
    const queueItem = { ...liveOrDownloadedItem(filePath, info), sourceUrl: url, requestedBy: webRequester(req) };

    // Queueing into silence still starts playback, exactly as !play does -
    // otherwise the bot would sit idle with a track waiting in its queue.
    const busy = bot.status === 'playing' || bot.status === 'paused';
    const queued = mode === 'queue' && busy;
    if (queued) {
      bot.queue.add(queueItem);
    } else {
      // insertNext(), not add()+playAt(length-1) - the latter would strand
      // anything already queued behind the new current index.
      bot.queue.insertNext(queueItem);
      await bot.playItem(queueItem);
    }

    // Save to MusicRequest History
    try {
      if (queueItem.sourceUrl && bot.currentConfig.serverConfigId) {
        await saveMusicRequest(req.app.locals.prisma, bot.currentConfig.serverConfigId, queueItem.sourceUrl, queueItem.title, queueItem.source === 'live');
      }
    } catch (saveErr) {
      console.error('[music-bots.routes] Failed to save music request history:', saveErr);
    }

    res.json({ success: true, queueItem, queued, position: bot.queue.length });
  } catch (err: any) {
    // A deliberate 4xx (bad url, bad mode, bot not connected) has to survive:
    // wrapping everything turned "you sent a bad value" into "the server broke".
    next(err instanceof AppError ? err : new AppError(500, `Failed to play URL: ${err.message}`));
  }
});

// POST /:id/play-radio — Play a radio station (streaming)
musicBotRoutes.post('/:id/play-radio', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const id = Number.parseInt(req.params.id as string);
    const { stationId } = req.body;
    if (!stationId) throw new AppError(400, 'stationId is required');

    const bot = manager.getBot(id);
    if (!bot) throw new AppError(404, 'Music bot not found');
    if (bot.status !== 'connected' && bot.status !== 'playing' && bot.status !== 'paused') {
      throw botNotConnected();
    }

    const station = await prisma.radioStation.findFirst({ where: { id: Number.parseInt(stationId), ...onCallersServers(req) } });
    if (!station) throw new AppError(404, 'Radio station not found');
    (await loadBlocklist(prisma, bot.currentConfig.serverConfigId)).check(stationFacts(station));

    const queueItem = {
      id: `radio_${station.id}`,
      title: station.name,
      artist: station.genre ?? 'Radio',
      filePath: '',
      source: 'radio' as const,
      streamUrl: station.url,
    };

    await bot.playStream(queueItem);
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /:id/pause
musicBotRoutes.post('/:id/pause', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    bot.pause();
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /:id/resume
musicBotRoutes.post('/:id/resume', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    bot.resume();
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /:id/stop-playback
musicBotRoutes.post('/:id/stop-playback', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    bot.stopAudio();
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /:id/skip
musicBotRoutes.post('/:id/skip', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    bot.skip();
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /:id/previous
musicBotRoutes.post('/:id/previous', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    bot.previous();
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /:id/seek
musicBotRoutes.post('/:id/seek', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    const { seconds } = req.body;
    bot.seek(Number.parseFloat(seconds) || 0);
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /:id/volume
musicBotRoutes.post('/:id/volume', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const id = Number.parseInt(req.params.id as string);
    const { volume } = req.body;
    const vol = Math.max(0, Math.min(100, Number.parseInt(volume) || 50));

    const bot = manager.getBot(id);
    if (bot) bot.setVolume(vol);
    await prisma.musicBot.update({ where: { id }, data: { volume: vol } });

    res.json({ success: true, volume: vol });
  } catch (err) { next(err); }
});

// GET /:id/state — Full playback state
musicBotRoutes.get('/:id/state', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');

    const progress = bot.playbackProgress;
    const state = {
      status: bot.status,
      connection: manager.getConnectionInfo(bot.id),
      deniedAction: bot.deniedAction,
      nowPlaying: bot.nowPlaying,
      position: progress?.position ?? 0,
      duration: progress?.duration ?? 0,
      volume: bot.currentConfig.volume,
      queue: bot.queue.getAll(),
      currentIndex: bot.queue.index,
      shuffle: bot.queue.shuffle,
      fair: bot.queue.fair,
      repeat: bot.queue.repeat,
      isStreaming: bot.isStreaming,
      videoStream: bot.videoStreamStatus,
      lastLiveEnd: bot.lastLiveEnd,
      voteSkip: manager.getVoteSkipStatus(bot.id),
    };
    res.json({ ...state, queue: await withAvatars(req.app.locals.prisma, state.queue, (i) => ({ id: webUserId(i.requestedBy) })) });
  } catch (err) { next(err); }
});

// GET /:id/live-thumbnail?kind=audio|video — The running live stream's preview picture, fetched by
// the backend so the platform (Twitch, Kick...) never sees the addresses of the manager's viewers
const LIVE_THUMBNAIL_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const LIVE_THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;
musicBotRoutes.get('/:id/live-thumbnail', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    const url = bot.liveThumbnailUrl(req.query.kind === 'video' ? 'video' : 'audio');
    if (!url) throw new AppError(404, 'No live preview picture');
    // The address came from yt-dlp (the platform's page): the same SSRF rules as any user-chosen URL
    const check = await validateUrl(url, { allowedProtocols: ['https:'] });
    if (!check.valid) throw new AppError(404, 'No live preview picture');
    const r = await axios.get<ArrayBuffer>(url, {
      ...ssrfSafeAxiosOptions,
      responseType: 'arraybuffer',
      timeout: 8_000,
      maxRedirects: 3,
      maxContentLength: LIVE_THUMBNAIL_MAX_BYTES,
      validateStatus: (s) => s === 200,
    }).catch(() => null);
    const type = String(r?.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (!r || !LIVE_THUMBNAIL_TYPES.includes(type)) throw new AppError(404, 'No live preview picture');
    res.set('Cache-Control', 'private, max-age=60').type(type).send(Buffer.from(r.data));
  } catch (err) { next(err); }
});

// === Queue ===

// GET /:id/queue
musicBotRoutes.get('/:id/queue', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    res.json({
      items: bot.queue.getAll(),
      shuffle: bot.queue.shuffle,
      fair: bot.queue.fair,
      repeat: bot.queue.repeat,
    });
  } catch (err) { next(err); }
});

// POST /:id/queue — Enqueue a song
musicBotRoutes.post('/:id/queue', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');

    const { songId } = req.body;
    const song = await prisma.song.findFirst({ where: { id: Number.parseInt(songId), ...onCallersServers(req) } });
    if (!song) throw new AppError(404, 'Song not found');
    (await loadBlocklist(prisma, bot.currentConfig.serverConfigId)).check(songFacts(song));

    const queueItem = {
      id: String(song.id),
      title: song.title,
      artist: song.artist ?? undefined,
      duration: song.duration ?? undefined,
      filePath: song.filePath,
      source: song.source as any,
      sourceUrl: song.sourceUrl ?? undefined,
      requestedBy: webRequester(req),
    };

    // Queueing into silence starts playback, the same as play-url's 'queue'
    // mode - otherwise the bot would sit idle with a track waiting.
    const queued = bot.status !== 'connected';
    if (queued) {
      bot.queue.add(queueItem);
    } else {
      bot.queue.insertNext(queueItem);
      await bot.play(queueItem);
    }

    res.json({ success: true, queued, queueLength: bot.queue.length });
  } catch (err) { next(err); }
});

// POST /:id/queue/playlist — Load playlist into queue
musicBotRoutes.post('/:id/queue/playlist', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');

    const { playlistId, clearFirst } = req.body;
    const playlist = await prisma.playlist.findUnique({
      where: { id: Number.parseInt(playlistId) },
      // A playlist can hold songs of any server; a non-admin gets only those of their own servers
      include: { songs: { where: { song: onCallersServers(req) }, include: { song: true }, orderBy: { position: 'asc' } } },
    });
    if (!playlist) throw new AppError(404, 'Playlist not found');

    // Blocked titles are left out, the rest plays; nothing but blocked titles is refused with the reason of the first
    const blocklist = await loadBlocklist(prisma, bot.currentConfig.serverConfigId);
    const allowed = playlist.songs.filter((ps: any) => !blocklist.find(songFacts(ps.song)));
    if (allowed.length === 0 && playlist.songs.length > 0) blocklist.check(songFacts(playlist.songs[0].song));

    if (clearFirst) bot.queue.clear();

    const items = allowed.map((ps: any) => ({
      id: String(ps.song.id),
      title: ps.song.title,
      artist: ps.song.artist ?? undefined,
      duration: ps.song.duration ?? undefined,
      filePath: ps.song.filePath,
      source: ps.song.source as any,
      sourceUrl: ps.song.sourceUrl ?? undefined,
      requestedBy: webRequester(req),
    }));

    bot.queue.addMany(items);
    // A replaced queue ("load & play") starts on its first track, and so does
    // an idle bot - otherwise the playlist would just sit there.
    const status = bot.status;
    if (status === 'connected' || (clearFirst && (status === 'playing' || status === 'paused'))) {
      const first = bot.queue.next();
      if (first) await (first.streamUrl ? bot.playStream(first) : bot.play(first));
    }
    res.json({ success: true, queueLength: bot.queue.length, blocked: playlist.songs.length - allowed.length });
  } catch (err) { next(err); }
});

// DELETE /:id/queue/:index — Remove from queue
musicBotRoutes.delete('/:id/queue/:index', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');

    // By position, not id: the same song can be queued twice
    bot.queue.removeAt(Number.parseInt(req.params.index as string));
    res.json({ success: true });
  } catch (err) { next(err); }
});

// DELETE /:id/queue — Clear queue
musicBotRoutes.delete('/:id/queue', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    bot.queue.clear();
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /:id/queue/shuffle
musicBotRoutes.post('/:id/queue/shuffle', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    bot.queue.setShuffle(req.body.enabled ?? true);
    res.json({ success: true, shuffle: bot.queue.shuffle });
  } catch (err) { next(err); }
});

// POST /:id/queue/repeat
musicBotRoutes.post('/:id/queue/repeat', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    const mode = req.body.mode ?? 'off';
    // No 'queue' mode: played tracks leave the queue, so there is nothing to loop over
    if (!['off', 'track'].includes(mode)) throw new AppError(400, 'Invalid repeat mode');
    bot.queue.setRepeat(mode);
    res.json({ success: true, repeat: bot.queue.repeat });
  } catch (err) { next(err); }
});

// POST /:id/queue/:index/play — Play track at queue index now, pulling it to
// the front so the tracks that were ahead of it aren't skipped
musicBotRoutes.post('/:id/queue/:index/play', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');

    const index = Number.parseInt(req.params.index as string);
    const item = bot.queue.playNow(index);
    if (!item) throw new AppError(400, 'Invalid queue index');

    if (item.streamUrl) {
      await bot.playStream(item);
    } else {
      await bot.play(item);
    }
    res.json({ success: true, nowPlaying: { title: item.title, artist: item.artist } });
  } catch (err) { next(err); }
});

// PUT /:id/queue/move — Move queue item from one position to another
musicBotRoutes.put('/:id/queue/move', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');

    const { from, to } = req.body;
    if (typeof from !== 'number' || typeof to !== 'number') throw new AppError(400, 'from and to are required');
    const moved = bot.queue.move(from, to);
    if (!moved) throw new AppError(400, 'Invalid indices');
    res.json({ success: true });
  } catch (err) { next(err); }
});

// === Video Streaming ===

const allowedVideo = async (req: Request, bot: VoiceBot, source: unknown) =>
  allowedVideoSource(await loadBlocklist(req.app.locals.prisma, bot.currentConfig.serverConfigId), String(source));

// POST /:id/stream/start — Start video stream
musicBotRoutes.post('/:id/stream/start', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    const { source, preset, framerate, bitrate, volume } = req.body;
    if (!source) throw new AppError(400, 'source is required');
    // What the caller leaves out comes from the connection's streaming settings. A named preset brings its own
    // frame rate and bitrate, as with !stream; the volume has no control in the interface.
    const defaults = await getStreamDefaults(req.app.locals.prisma, bot.currentConfig.serverConfigId);
    await bot.startVideoStream(
      await allowedVideo(req, bot, source),
      preset ?? defaults.preset,
      framerate ?? (preset ? undefined : defaults.framerate),
      bitrate ?? (preset ? undefined : defaults.bitrate),
      undefined,
      volume ?? defaults.volume,
    );
    res.json({ success: true, status: bot.videoStreamStatus });
  } catch (err) {
    if (!(err instanceof VideoStreamLimitError)) return next(err);
    const mayKnow = await Promise.all(err.bots.map((b) => req.user!.role === 'admin'
      || mayUseMusicBot(req.app.locals.prisma, req.app.locals.connectionPool, req.user!.id, { serverConfigId: b.serverConfigId, voicePort: b.serverPort }).catch(() => false)));
    next(err.naming((b) => mayKnow[err.bots.indexOf(b)]));
  }
});

// POST /:id/stream/stop — Stop video stream
musicBotRoutes.post('/:id/stream/stop', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    await bot.stopVideoStream();
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /:id/stream/source — Change video source
musicBotRoutes.post('/:id/stream/source', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    const { source } = req.body;
    if (!source) throw new AppError(400, 'source is required');
    await bot.setVideoSource(await allowedVideo(req, bot, source));
    res.json({ success: true });
  } catch (err) { next(err); }
});

// GET /:id/stream/queue — What is lined up behind the current video
musicBotRoutes.get('/:id/stream/queue', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    res.json({ nowPlaying: bot.videoNowPlaying, queue: bot.videoQueue });
  } catch (err) { next(err); }
});

// POST /:id/stream/queue — Line a video up behind the current one
musicBotRoutes.post('/:id/stream/queue', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    if (!bot.videoStreaming) throw new AppError(409, 'No active video stream to queue behind');
    const { source, title } = req.body;
    if (!source) throw new AppError(400, 'source is required');
    const queued = bot.enqueueVideo(await allowedVideo(req, bot, source), title || source, req.body.requestedBy);
    res.json({ success: true, item: queued, queue: bot.videoQueue });
  } catch (err) { next(err); }
});

// DELETE /:id/stream/queue/:itemId — Drop one entry from the queue
musicBotRoutes.delete('/:id/stream/queue/:itemId', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    if (!bot.removeFromVideoQueue(req.params.itemId as string)) {
      throw new AppError(404, 'Queue entry not found');
    }
    res.json({ success: true, queue: bot.videoQueue });
  } catch (err) { next(err); }
});

// POST /:id/stream/skip — Cut the current video short and move on
musicBotRoutes.post('/:id/stream/skip', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    if (!bot.videoStreaming) throw new AppError(409, 'No active video stream');
    const next_ = await bot.skipVideo();
    res.json({ success: true, nowPlaying: next_, queue: bot.videoQueue });
  } catch (err) { next(err); }
});

// GET /:id/stream/status — Get video stream status
musicBotRoutes.get('/:id/stream/status', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    res.json(bot.videoStreamStatus);
  } catch (err) { next(err); }
});

// DELETE /:id/stream/viewer/:clid — Kick a viewer
musicBotRoutes.delete('/:id/stream/viewer/:clid', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    await bot.kickVideoViewer(Number.parseInt(req.params.clid as string));
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /:id/stream/webrtc/offer — Get WebRTC offer for preview player
musicBotRoutes.post('/:id/stream/webrtc/offer', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    const offer = await bot.getWebRtcOffer();
    if (!offer) throw new AppError(400, 'No active video stream');
    res.json(offer);
  } catch (err) { next(err); }
});

// POST /:id/stream/webrtc/answer — Set WebRTC answer from preview player
musicBotRoutes.post('/:id/stream/webrtc/answer', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    const { sdp } = req.body;
    if (!sdp) throw new AppError(400, 'sdp is required');
    await bot.setWebRtcAnswer(sdp);
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /:id/stream/webrtc/ice — Add ICE candidate from preview player
musicBotRoutes.post('/:id/stream/webrtc/ice', async (req: Request, res: Response, next) => {
  try {
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(Number.parseInt(req.params.id as string));
    if (!bot) throw new AppError(404, 'Music bot not found');
    const { candidate, sdpMid, sdpMLineIndex } = req.body;
    await bot.addWebRtcIceCandidate(candidate, sdpMid, sdpMLineIndex ?? 0);
    res.json({ success: true });
  } catch (err) { next(err); }
});

// GET /:id/player-widget-token — Get the public player widget token for this bot
musicBotRoutes.get('/:id/player-widget-token', async (req: Request, res: Response, next) => {
  try {
    const id = Number.parseInt(req.params.id as string);
    const token = playerWidgetToken(id);
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    res.json({
      token,
      jsonUrl: `${baseUrl}/api/widget/player/${id}/data?token=${token}`,
      bbcodeUrl: `${baseUrl}/api/widget/player/${id}/bbcode?token=${token}`,
    });
  } catch (err) { next(err); }
});
