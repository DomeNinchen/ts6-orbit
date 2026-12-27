/**
 * Settings routes — app-wide configuration (admin only).
 * Currently handles yt-dlp cookie file management.
 */

import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { AppError } from '../middleware/error-handler.js';
import { config } from '../config.js';
import { buildChain, normalizeAddress, suggestHops, trustProxyEnvValue } from '../utils/trust-proxy.js';
import { setYtCookieFile, getYtCookieFile } from '../voice/audio/youtube.js';
import { getDebugFlags, setDebugFlag, type DebugFlagName } from '../utils/debug-flags.js';
import { getScheduledRestartConfig, setScheduledRestartConfig, type ScheduledRestartConfig } from '../utils/scheduled-restart.js';
import { getOidcConfig, setOidcConfig, type OidcConfig } from '../utils/oidc-config.js';
import { getGithubToken, setGithubToken } from '../utils/github-token.js';
import { getKeepPlayedSongs, setKeepPlayedSongs } from '../utils/storage-settings.js';
import { setPrivacyNoticeEnabled } from '../utils/privacy-notice-settings.js';
import { getTempGroupRetentionDays, isValidTempGroupRetention, setTempGroupRetentionDays } from '../utils/temporary-groups.js';
import { getSupportRetentionDays, isValidSupportRetention, setSupportRetentionDays } from '../utils/support-queue.js';
import { ACCENT_PRESETS, DARK_BASE_THEMES, DESIGNS, LIGHT_BASE_THEMES, type AccentPreset, type BaseTheme, type Design } from '@ts6/common';
import { SUPPORT_RETENTION_MAX_DAYS, SUPPORT_RETENTION_MIN_DAYS, RAID_RETENTION_MAX_DAYS, RAID_RETENTION_MIN_DAYS } from '@ts6/common';
import { getRaidRetentionDays, isValidRaidRetention, setRaidRetentionDays } from '../utils/raid-protection.js';
import { TEMP_GROUP_RETENTION_MAX_DAYS, TEMP_GROUP_RETENTION_MIN_DAYS, MODERATION_RETENTION_MAX_DAYS, MODERATION_RETENTION_MIN_DAYS } from '@ts6/common';
import { getModerationRetentionDays, isValidModerationRetention, setModerationRetentionDays } from '../utils/moderation-history.js';
import {
  getUserHistorySettings,
  setUserHistorySettings,
  isValidUserHistoryInterval,
  isValidUserHistoryRetention,
  USER_HISTORY_DEFAULTS,
  USER_HISTORY_INTERVAL_OPTIONS,
  USER_HISTORY_RETENTION_MIN_DAYS,
  USER_HISTORY_RETENTION_MAX_DAYS,
  type UserHistorySettings,
} from '../utils/user-history-settings.js';
import type { UserHistorySampler } from '../ts-client/user-history-sampler.js';
import { CONSOLE_AUDIT_RETENTION_BOUNDS, FLOW_VERSIONS_KEPT_MAX, FLOW_VERSIONS_KEPT_MIN } from '@ts6/common';
import { getConsoleSettings, setConsoleSettings } from '../utils/console-settings.js';
import {
  getBotLogSettings, setBotLogSettings, isValidBotLogRetention, isValidBotLogMaxRows, isValidBotFlowMaxConcurrent,
  BOT_LOG_RETENTION_MIN_DAYS, BOT_LOG_RETENTION_MAX_DAYS, BOT_LOG_MAX_ROWS_MIN, BOT_LOG_MAX_ROWS_MAX, BOT_LOG_DEFAULTS,
  BOT_FLOW_MAX_CONCURRENT_MIN, BOT_FLOW_MAX_CONCURRENT_MAX,
  BOT_FLOW_MAX_RUNTIME_MIN, BOT_FLOW_MAX_RUNTIME_MAX, isValidBotFlowMaxRuntime,
  BOT_FLOW_RECORDING_POLL_MIN, BOT_FLOW_RECORDING_POLL_MAX, isValidRecordingPoll, isValidFlowVersionsKept,
  type BotLogSettings,
} from '../utils/bot-log-settings.js';
import { pruneBotLogs, botLogStats } from '../utils/bot-log-retention.js';
import { pruneAllFlowVersions } from '../utils/flow-versions.js';
import { getVideoStreamLimit, isValidVideoStreamLimit, setVideoStreamLimit, VIDEO_STREAM_LIMIT_MAX } from '../utils/stream-defaults.js';
import {
  webhookSettings, saveWebhookSettings, isValidWebhookSetting, WEBHOOK_DEFAULTS, WEBHOOK_BOUNDS, WEBHOOK_LIMITS, type WebhookSettings,
} from '../utils/webhook-settings.js';
import { forceCookieCheck } from '../utils/yt-cookie-check.js';
import type { VoiceBotManager } from '../voice/voice-bot-manager.js';

const settingsRoutes: Router = Router();

// Cookie file stored in the backend data directory (persisted in Docker volume)
const COOKIE_DIR = path.resolve('data');
const COOKIE_PATH = path.join(COOKIE_DIR, 'yt-cookies.txt');

const upload = multer({
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB max
  storage: multer.memoryStorage(),
});

// Admin-only guard
function requireAdmin(req: Request, _res: Response, next: Function) {
  if ((req as any).user?.role !== 'admin') {
    return next(new AppError(403, 'Admin access required'));
  }
  next();
}

// GET /api/settings/yt-cookies — Check cookie file status
settingsRoutes.get('/yt-cookies', requireAdmin, (_req: Request, res: Response) => {
  const exists = fs.existsSync(COOKIE_PATH);
  const activePath = getYtCookieFile();
  res.json({
    active: !!activePath,
    exists,
    size: exists ? fs.statSync(COOKIE_PATH).size : 0,
    path: activePath,
  });
});

// POST /api/settings/yt-cookies — Upload cookie file
settingsRoutes.post('/yt-cookies', requireAdmin, upload.single('cookies'), async (req: Request, res: Response, next) => {
  try {
    if (!req.file) {
      // Check if raw text was sent in body
      const text = req.body?.text;
      if (!text || typeof text !== 'string') {
        throw new AppError(400, 'No cookie file or text provided');
      }
      fs.mkdirSync(COOKIE_DIR, { recursive: true });
      fs.writeFileSync(COOKIE_PATH, text, 'utf-8');
    } else {
      fs.mkdirSync(COOKIE_DIR, { recursive: true });
      fs.writeFileSync(COOKIE_PATH, req.file.buffer);
    }

    setYtCookieFile(COOKIE_PATH);
    const size = fs.statSync(COOKIE_PATH).size;
    console.log(`[yt-dlp] Cookie file uploaded (${size} bytes)`);
    // Validate right away rather than waiting for the next periodic check, so
    // the admin gets immediate feedback on whether the upload actually works.
    const check = await forceCookieCheck();
    res.json({ success: true, size, ...check });
  } catch (err) { next(err); }
});

// DELETE /api/settings/yt-cookies — Remove cookie file
settingsRoutes.delete('/yt-cookies', requireAdmin, async (_req: Request, res: Response, next) => {
  try {
    if (fs.existsSync(COOKIE_PATH)) {
      fs.unlinkSync(COOKIE_PATH);
    }
    setYtCookieFile(null);
    console.log('[yt-dlp] Cookie file removed');
    await forceCookieCheck();
    res.json({ success: true });
  } catch (err) { next(err); }
});

const VALID_DEBUG_FLAGS: DebugFlagName[] = ['voice', 'rankCheck', 'query', 'streamSignaling', 'streamAudio'];

// GET /api/settings/debug-flags — Current debug-logging toggle states
settingsRoutes.get('/debug-flags', requireAdmin, (_req: Request, res: Response) => {
  res.json(getDebugFlags());
});

// PUT /api/settings/debug-flags/:name — Toggle one debug-logging flag
settingsRoutes.put('/debug-flags/:name', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const name = req.params.name as DebugFlagName;
    if (!VALID_DEBUG_FLAGS.includes(name)) {
      throw new AppError(400, `Unknown debug flag: ${name}`);
    }
    const { enabled } = req.body;
    if (typeof enabled !== 'boolean') {
      throw new AppError(400, 'enabled must be a boolean');
    }
    const prisma = req.app.locals.prisma;
    await setDebugFlag(prisma, name, enabled);
    console.log(`[Settings] Debug flag '${name}' set to ${enabled}`);
    if (name === 'streamAudio') await req.app.locals.voiceBotManager?.pushSidecarDebug();
    res.json(getDebugFlags());
  } catch (err) { next(err); }
});

// GET /api/settings/client-ip — How this very request reached the backend and whom the
// backend takes for the client, so an admin can check TRUST_PROXY against their own
// address instead of guessing how many proxies sit in front of the app.
settingsRoutes.get('/client-ip', requireAdmin, (req: Request, res: Response) => {
  const header = (name: string): string | null => {
    const value = req.headers[name];
    const text = Array.isArray(value) ? value.join(', ') : value;
    return text && text.trim() !== '' ? text : null;
  };
  const forwardedFor = header('x-forwarded-for');
  const chain = buildChain(req.socket.remoteAddress, forwardedFor ?? undefined);
  res.json({
    ip: normalizeAddress(req.ip ?? ''),
    socketAddress: req.socket.remoteAddress ? normalizeAddress(req.socket.remoteAddress) : null,
    forwardedFor,
    realIp: header('x-real-ip'),
    trustProxy: {
      description: config.trustProxy.description,
      envValue: trustProxyEnvValue(config.trustProxy.value),
      fromEnv: config.trustProxy.fromEnv,
      warning: config.trustProxy.warning ?? null,
    },
    chain,
    suggestedHops: suggestHops(chain),
  });
});

// Both reset endpoints below wipe the table across every server (not just
// the one currently selected in the UI) and reset its id counter back to 1
// - see clusterzx/ts6-manager#58. SQLite's autoincrement counter is per
// table, not per-server, so there's no way to "reset" it without actually
// emptying the whole table first; that's why the frontend disclaims this as
// an all-servers action.

// POST /api/settings/reset-radio-station-ids — Delete ALL radio stations (every server) and reset the id counter
settingsRoutes.post('/reset-radio-station-ids', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const { count } = await prisma.radioStation.deleteMany({});
    await prisma.$executeRawUnsafe(`DELETE FROM sqlite_sequence WHERE name = 'RadioStation'`);
    console.log(`[Settings] Reset radio station IDs (${count} station(s) deleted)`);
    res.json({ deletedCount: count });
  } catch (err) { next(err); }
});

// POST /api/settings/reset-music-bot-ids — Stop + delete ALL music bots (every server) and reset the id counter
settingsRoutes.post('/reset-music-bot-ids', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const count = await manager.removeAllBots();
    await prisma.$executeRawUnsafe(`DELETE FROM sqlite_sequence WHERE name = 'MusicBot'`);
    console.log(`[Settings] Reset music bot IDs (${count} bot(s) deleted)`);
    res.json({ deletedCount: count });
  } catch (err) { next(err); }
});

// GET/PUT /api/settings/temporary-groups — how long ended temporary group memberships stay listed (R13)
settingsRoutes.get('/temporary-groups', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    res.json({
      retentionDays: await getTempGroupRetentionDays(req.app.locals.prisma),
      retentionMin: TEMP_GROUP_RETENTION_MIN_DAYS,
      retentionMax: TEMP_GROUP_RETENTION_MAX_DAYS,
    });
  } catch (err) { next(err); }
});

settingsRoutes.put('/temporary-groups', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { retentionDays } = req.body ?? {};
    if (!isValidTempGroupRetention(retentionDays)) {
      throw new AppError(400, `retentionDays must be a whole number from ${TEMP_GROUP_RETENTION_MIN_DAYS} to ${TEMP_GROUP_RETENTION_MAX_DAYS}`);
    }
    await setTempGroupRetentionDays(req.app.locals.prisma, retentionDays);
    res.json({ retentionDays });
  } catch (err) { next(err); }
});

// GET/PUT /api/settings/moderation — how long kicks, bans and moves without a case stay in the moderation files (#703)
settingsRoutes.get('/moderation', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    res.json({ retentionDays: await getModerationRetentionDays(req.app.locals.prisma), retentionMin: MODERATION_RETENTION_MIN_DAYS, retentionMax: MODERATION_RETENTION_MAX_DAYS });
  } catch (err) { next(err); }
});

settingsRoutes.put('/moderation', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { retentionDays } = req.body ?? {};
    if (!isValidModerationRetention(retentionDays)) {
      throw new AppError(400, `retentionDays must be a whole number from ${MODERATION_RETENTION_MIN_DAYS} to ${MODERATION_RETENTION_MAX_DAYS}`);
    }
    await setModerationRetentionDays(req.app.locals.prisma, retentionDays);
    res.json({ retentionDays });
  } catch (err) { next(err); }
});

// GET/PUT /api/settings/support-queue — how long ended support cases are kept (R14, all virtual servers)
settingsRoutes.get('/support-queue', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    res.json({ retentionDays: await getSupportRetentionDays(req.app.locals.prisma), retentionMin: SUPPORT_RETENTION_MIN_DAYS, retentionMax: SUPPORT_RETENTION_MAX_DAYS });
  } catch (err) { next(err); }
});

settingsRoutes.put('/support-queue', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { retentionDays } = req.body ?? {};
    if (!isValidSupportRetention(retentionDays)) {
      throw new AppError(400, `retentionDays must be a whole number from ${SUPPORT_RETENTION_MIN_DAYS} to ${SUPPORT_RETENTION_MAX_DAYS}`);
    }
    await setSupportRetentionDays(req.app.locals.prisma, retentionDays);
    res.json({ retentionDays });
  } catch (err) { next(err); }
});

// GET/PUT /api/settings/raid-protection — how long closed raid incidents are kept (R15, all virtual servers)
settingsRoutes.get('/raid-protection', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    res.json({ retentionDays: await getRaidRetentionDays(req.app.locals.prisma), retentionMin: RAID_RETENTION_MIN_DAYS, retentionMax: RAID_RETENTION_MAX_DAYS });
  } catch (err) { next(err); }
});

settingsRoutes.put('/raid-protection', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { retentionDays } = req.body ?? {};
    if (!isValidRaidRetention(retentionDays)) {
      throw new AppError(400, `retentionDays must be a whole number from ${RAID_RETENTION_MIN_DAYS} to ${RAID_RETENTION_MAX_DAYS}`);
    }
    await setRaidRetentionDays(req.app.locals.prisma, retentionDays);
    res.json({ retentionDays });
  } catch (err) { next(err); }
});

// GET/PUT /api/settings/video-streams — how many video streams may run at once in the whole manager
settingsRoutes.get('/video-streams', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    res.json({ limit: await getVideoStreamLimit(req.app.locals.prisma), max: VIDEO_STREAM_LIMIT_MAX });
  } catch (err) { next(err); }
});

settingsRoutes.put('/video-streams', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { limit } = req.body ?? {};
    if (!isValidVideoStreamLimit(limit)) throw new AppError(400, `limit must be a whole number from 1 to ${VIDEO_STREAM_LIMIT_MAX}`);
    await setVideoStreamLimit(req.app.locals.prisma, limit);
    res.json({ limit, max: VIDEO_STREAM_LIMIT_MAX });
  } catch (err) { next(err); }
});

// GET /api/settings/scheduled-restart — Current scheduled-restart config
settingsRoutes.get('/scheduled-restart', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    res.json(await getScheduledRestartConfig(prisma));
  } catch (err) { next(err); }
});

// PUT /api/settings/scheduled-restart — Update scheduled-restart config
settingsRoutes.put('/scheduled-restart', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { backendEnabled, sidecarEnabled, time, days } = req.body;
    if (typeof backendEnabled !== 'boolean' || typeof sidecarEnabled !== 'boolean') {
      throw new AppError(400, 'backendEnabled and sidecarEnabled must be booleans');
    }
    if (typeof time !== 'string' || !/^([01]\d|2[0-3]):([0-5]\d)$/.test(time)) {
      throw new AppError(400, 'time must be HH:MM (24h)');
    }
    if (!Array.isArray(days) || days.some((d: any) => typeof d !== 'number' || d < 0 || d > 6)) {
      throw new AppError(400, 'days must be an array of numbers 0-6');
    }

    const config: ScheduledRestartConfig = { backendEnabled, sidecarEnabled, time, days };
    const prisma = req.app.locals.prisma;
    await setScheduledRestartConfig(prisma, config);
    console.log(`[Settings] Scheduled restart config updated: ${JSON.stringify(config)}`);
    res.json(config);
  } catch (err) { next(err); }
});

// GET /api/settings/oidc — current SSO config (never returns the actual client secret, just whether one is set)
settingsRoutes.get('/oidc', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const oidc = await getOidcConfig(prisma);
    res.json({
      enabled: oidc.enabled,
      issuer: oidc.issuer,
      clientId: oidc.clientId,
      buttonLabel: oidc.buttonLabel,
      hasClientSecret: !!oidc.clientSecret,
    });
  } catch (err) { next(err); }
});

// PUT /api/settings/oidc — update SSO config. clientSecret: '' means "keep the existing one" (same convention as server connections' apiKey/sshPassword)
settingsRoutes.put('/oidc', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { enabled, issuer, clientId, clientSecret, buttonLabel } = req.body;
    if (typeof enabled !== 'boolean') throw new AppError(400, 'enabled must be a boolean');
    if (typeof issuer !== 'string' || typeof clientId !== 'string') throw new AppError(400, 'issuer and clientId must be strings');
    if (enabled) {
      try { new URL(issuer); } catch { throw new AppError(400, 'issuer must be a valid URL'); }
      if (!clientId) throw new AppError(400, 'clientId is required to enable SSO');
    }

    const prisma = req.app.locals.prisma;
    const existing = await getOidcConfig(prisma);
    const next_: OidcConfig = {
      enabled,
      issuer,
      clientId,
      clientSecret: clientSecret === '' ? existing.clientSecret : String(clientSecret ?? ''),
      buttonLabel: buttonLabel || existing.buttonLabel,
    };
    await setOidcConfig(prisma, next_);
    res.json({
      enabled: next_.enabled,
      issuer: next_.issuer,
      clientId: next_.clientId,
      buttonLabel: next_.buttonLabel,
      hasClientSecret: !!next_.clientSecret,
    });
  } catch (err) { next(err); }
});

// GET /api/settings/github-token — whether a token is configured (never returns the actual value)
settingsRoutes.get('/github-token', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const token = await getGithubToken(prisma);
    res.json({ hasToken: !!token });
  } catch (err) { next(err); }
});

// PUT /api/settings/github-token — set/replace the token used for the update-checker's GitHub API calls
settingsRoutes.put('/github-token', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { token } = req.body;
    if (typeof token !== 'string' || !token.trim()) throw new AppError(400, 'token is required');
    const prisma = req.app.locals.prisma;
    await setGithubToken(prisma, token.trim());
    res.json({ hasToken: true });
  } catch (err) { next(err); }
});

// DELETE /api/settings/github-token — remove it, falling back to unauthenticated GitHub API calls (60/hour)
settingsRoutes.delete('/github-token', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    await setGithubToken(prisma, null);
    res.json({ hasToken: false });
  } catch (err) { next(err); }
});

// GET /api/settings/webgui-theme — the installation-wide default accent preset (any logged-in
// user needs to read this, not just admins, so it can be applied for everyone on load)
settingsRoutes.get('/webgui-theme', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const row = await prisma.appSetting.findUnique({ where: { key: 'webgui_accent_preset' } });
    const preset = (row?.value && (ACCENT_PRESETS as readonly string[]).includes(row.value)) ? row.value : 'violet';
    res.json({ preset });
  } catch (err) { next(err); }
});

// PUT /api/settings/webgui-theme — admin sets the installation-wide default (individual users
// can still override it for themselves; that override never touches this setting)
settingsRoutes.put('/webgui-theme', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { preset } = req.body;
    if (!ACCENT_PRESETS.includes(preset)) {
      throw new AppError(400, `Unknown accent preset: ${preset}`);
    }
    const prisma = req.app.locals.prisma;
    await prisma.appSetting.upsert({
      where: { key: 'webgui_accent_preset' },
      create: { key: 'webgui_accent_preset', value: preset },
      update: { value: preset },
    });
    console.log(`[Settings] WebGui accent preset set to '${preset}'`);
    res.json({ preset: preset as AccentPreset });
  } catch (err) { next(err); }
});

// Dark and light themes share one list - a base theme carries its own light/dark nature,
// there is no separate light/dark setting to keep in sync with it.
const BASE_THEMES = [...DARK_BASE_THEMES, ...LIGHT_BASE_THEMES];

// GET /api/settings/webgui-base-theme — the installation-wide default base theme (background/
// surface palette), independent of the accent preset above - any logged-in user needs to read
// this so it can be applied for everyone on load.
settingsRoutes.get('/webgui-base-theme', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const row = await prisma.appSetting.findUnique({ where: { key: 'webgui_base_theme' } });
    const theme = (row?.value && (BASE_THEMES as readonly string[]).includes(row.value)) ? row.value : 'command-deck';
    res.json({ theme });
  } catch (err) { next(err); }
});

// PUT /api/settings/webgui-base-theme — admin sets the installation-wide default (individual
// users can still override it for themselves; that override never touches this setting)
settingsRoutes.put('/webgui-base-theme', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { theme } = req.body;
    if (!BASE_THEMES.includes(theme)) {
      throw new AppError(400, `Unknown base theme: ${theme}`);
    }
    const prisma = req.app.locals.prisma;
    await prisma.appSetting.upsert({
      where: { key: 'webgui_base_theme' },
      create: { key: 'webgui_base_theme', value: theme },
      update: { value: theme },
    });
    console.log(`[Settings] WebGui base theme set to '${theme}'`);
    res.json({ theme: theme as BaseTheme });
  } catch (err) { next(err); }
});

// GET /api/settings/webgui-design — the installation-wide default design; every logged-in user
// reads it so it can be applied on load.
settingsRoutes.get('/webgui-design', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const row = await prisma.appSetting.findUnique({ where: { key: 'webgui_design' } });
    const design = (row?.value && (DESIGNS as readonly string[]).includes(row.value)) ? row.value : 'cockpit';
    res.json({ design });
  } catch (err) { next(err); }
});

// PUT /api/settings/webgui-design — admin sets the installation-wide default (users can still
// pick their own in their browser; that never touches this setting)
settingsRoutes.put('/webgui-design', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { design } = req.body;
    if (!DESIGNS.includes(design)) {
      throw new AppError(400, `Unknown design: ${design}`);
    }
    const prisma = req.app.locals.prisma;
    await prisma.appSetting.upsert({
      where: { key: 'webgui_design' },
      create: { key: 'webgui_design', value: design },
      update: { value: design },
    });
    console.log(`[Settings] WebGui design set to '${design}'`);
    res.json({ design: design as Design });
  } catch (err) { next(err); }
});

// PUT /api/settings/privacy-notice — admin switches the storage notice (the info bar about what the
// browser keeps) on or off for everyone. Reading it needs no login and lives at GET /api/public-config.
settingsRoutes.put('/privacy-notice', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { enabled } = req.body;
    if (typeof enabled !== 'boolean') throw new AppError(400, 'enabled must be a boolean');
    const prisma = req.app.locals.prisma;
    await setPrivacyNoticeEnabled(prisma, enabled);
    console.log(`[Settings] Privacy notice ${enabled ? 'enabled' : 'disabled'}`);
    res.json({ enabled });
  } catch (err) { next(err); }
});

// GET /api/settings/music-cache — whether chat-played (!play/!queue/!stream) songs are kept in the library or cleaned up after an hour
settingsRoutes.get('/music-cache', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    res.json({ keepPlayedSongs: await getKeepPlayedSongs(prisma) });
  } catch (err) { next(err); }
});

// PUT /api/settings/music-cache
settingsRoutes.put('/music-cache', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { keepPlayedSongs } = req.body;
    if (typeof keepPlayedSongs !== 'boolean') throw new AppError(400, 'keepPlayedSongs must be a boolean');
    const prisma = req.app.locals.prisma;
    await setKeepPlayedSongs(prisma, keepPlayedSongs);
    res.json({ keepPlayedSongs });
  } catch (err) { next(err); }
});

// What the History tab's "Recording" card needs besides the two values: the
// allowed choices and the defaults, so the frontend never hard-codes them.
const userHistorySettingsResponse = (settings: UserHistorySettings) => ({
  ...settings,
  defaults: USER_HISTORY_DEFAULTS,
  intervalOptions: USER_HISTORY_INTERVAL_OPTIONS,
  retentionBounds: { min: USER_HISTORY_RETENTION_MIN_DAYS, max: USER_HISTORY_RETENTION_MAX_DAYS },
});

// GET /api/settings/user-history - sampling interval and retention of the long-term user-count history
settingsRoutes.get('/user-history', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    res.json(userHistorySettingsResponse(await getUserHistorySettings(prisma)));
  } catch (err) { next(err); }
});

// PUT /api/settings/user-history - takes effect immediately: the sampler
// restarts at the new interval, and a shorter retention prunes right away.
settingsRoutes.put('/user-history', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { intervalSeconds, retentionDays } = req.body ?? {};
    if (!isValidUserHistoryInterval(intervalSeconds)) {
      throw new AppError(400, `intervalSeconds must be one of: ${USER_HISTORY_INTERVAL_OPTIONS.join(', ')}`);
    }
    if (!isValidUserHistoryRetention(retentionDays)) {
      throw new AppError(400, `retentionDays must be a whole number between ${USER_HISTORY_RETENTION_MIN_DAYS} and ${USER_HISTORY_RETENTION_MAX_DAYS}`);
    }

    const prisma = req.app.locals.prisma;
    const saved = await setUserHistorySettings(prisma, { intervalSeconds, retentionDays });
    const sampler: UserHistorySampler = req.app.locals.userHistorySampler;
    await sampler.applySettings();
    console.log(`[Settings] User history set to every ${saved.intervalSeconds}s, kept for ${saved.retentionDays} day(s)`);
    res.json(userHistorySettingsResponse(saved));
  } catch (err) { next(err); }
});

// GET /api/settings/console - how the admin query console keeps its audit trail and protects the query flood limit
settingsRoutes.get('/console', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    res.json(await getConsoleSettings(prisma));
  } catch (err) { next(err); }
});

// PUT /api/settings/console
settingsRoutes.put('/console', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { auditRetentionDays, floodGuardEnabled } = req.body ?? {};

    if (!Number.isInteger(auditRetentionDays) || auditRetentionDays < CONSOLE_AUDIT_RETENTION_BOUNDS.min || auditRetentionDays > CONSOLE_AUDIT_RETENTION_BOUNDS.max) {
      throw new AppError(400, `auditRetentionDays must be a whole number between ${CONSOLE_AUDIT_RETENTION_BOUNDS.min} and ${CONSOLE_AUDIT_RETENTION_BOUNDS.max}`);
    }
    if (typeof floodGuardEnabled !== 'boolean') {
      throw new AppError(400, 'floodGuardEnabled must be a boolean');
    }

    const prisma = req.app.locals.prisma;
    const saved = await setConsoleSettings(prisma, { auditRetentionDays, floodGuardEnabled });
    console.log(`[Settings] Query console: audit trail kept ${saved.auditRetentionDays} days, flood guard ${saved.floodGuardEnabled ? 'on' : 'off'}`);
    res.json(saved);
  } catch (err) { next(err); }
});

// What the bot-log retention card needs besides the two values: the bounds,
// the defaults and the current row counts, so the frontend never hard-codes them.
const botLogSettingsResponse = async (prisma: any, settings: BotLogSettings) => ({
  ...settings,
  defaults: BOT_LOG_DEFAULTS,
  bounds: {
    retentionMin: BOT_LOG_RETENTION_MIN_DAYS,
    retentionMax: BOT_LOG_RETENTION_MAX_DAYS,
    maxRowsMin: BOT_LOG_MAX_ROWS_MIN,
    maxRowsMax: BOT_LOG_MAX_ROWS_MAX,
    maxConcurrentMin: BOT_FLOW_MAX_CONCURRENT_MIN,
    maxConcurrentMax: BOT_FLOW_MAX_CONCURRENT_MAX,
    maxRuntimeMin: BOT_FLOW_MAX_RUNTIME_MIN,
    maxRuntimeMax: BOT_FLOW_MAX_RUNTIME_MAX,
    recordingPollMin: BOT_FLOW_RECORDING_POLL_MIN,
    recordingPollMax: BOT_FLOW_RECORDING_POLL_MAX,
    flowVersionsKeptMin: FLOW_VERSIONS_KEPT_MIN,
    flowVersionsKeptMax: FLOW_VERSIONS_KEPT_MAX,
  },
  ...(await botLogStats(prisma)),
});

// GET /api/settings/bot-logs - how long the bot-flow execution history is kept
settingsRoutes.get('/bot-logs', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    res.json(await botLogSettingsResponse(prisma, await getBotLogSettings(prisma)));
  } catch (err) { next(err); }
});

// PUT /api/settings/bot-logs - applies at once: a shorter retention or lower cap prunes now
settingsRoutes.put('/bot-logs', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const { retentionDays, maxRows, maxConcurrentPerFlow } = req.body ?? {};
    const prisma = req.app.locals.prisma;
    // Optional, so a caller that only knows the older values keeps the current ones.
    const current = await getBotLogSettings(prisma);
    const maxRuntimeMinutes = req.body?.maxRuntimeMinutes ?? current.maxRuntimeMinutes;
    const recordingPollSeconds = req.body?.recordingPollSeconds ?? current.recordingPollSeconds;
    const flowVersionsKept = req.body?.flowVersionsKept ?? current.flowVersionsKept;
    if (!isValidFlowVersionsKept(flowVersionsKept)) {
      throw new AppError(400, `flowVersionsKept must be a whole number between ${FLOW_VERSIONS_KEPT_MIN} and ${FLOW_VERSIONS_KEPT_MAX}`);
    }
    if (!isValidRecordingPoll(recordingPollSeconds)) {
      throw new AppError(400, `recordingPollSeconds must be a whole number between ${BOT_FLOW_RECORDING_POLL_MIN} and ${BOT_FLOW_RECORDING_POLL_MAX}`);
    }
    if (!isValidBotFlowMaxRuntime(maxRuntimeMinutes)) {
      throw new AppError(400, `maxRuntimeMinutes must be a whole number between ${BOT_FLOW_MAX_RUNTIME_MIN} and ${BOT_FLOW_MAX_RUNTIME_MAX} (0 = no limit)`);
    }
    if (!isValidBotLogRetention(retentionDays)) {
      throw new AppError(400, `retentionDays must be a whole number between ${BOT_LOG_RETENTION_MIN_DAYS} and ${BOT_LOG_RETENTION_MAX_DAYS}`);
    }
    if (!isValidBotLogMaxRows(maxRows)) {
      throw new AppError(400, `maxRows must be a whole number between ${BOT_LOG_MAX_ROWS_MIN} and ${BOT_LOG_MAX_ROWS_MAX}`);
    }
    if (!isValidBotFlowMaxConcurrent(maxConcurrentPerFlow)) {
      throw new AppError(400, `maxConcurrentPerFlow must be a whole number between ${BOT_FLOW_MAX_CONCURRENT_MIN} and ${BOT_FLOW_MAX_CONCURRENT_MAX}`);
    }
    const saved = await setBotLogSettings(prisma, { retentionDays, maxRows, maxConcurrentPerFlow, maxRuntimeMinutes, recordingPollSeconds, flowVersionsKept });
    req.app.locals.botEngine?.setMaxConcurrentPerFlow(saved.maxConcurrentPerFlow);
    req.app.locals.botEngine?.setMaxRuntimeMinutes(saved.maxRuntimeMinutes);
    req.app.locals.botEngine?.setRecordingPollSeconds(saved.recordingPollSeconds);
    await pruneBotLogs(prisma);
    await pruneAllFlowVersions(prisma, saved.flowVersionsKept);
    console.log(`[Settings] Bot logs kept ${saved.retentionDays} day(s), capped at ${saved.maxRows} rows per table; ${saved.maxConcurrentPerFlow} concurrent executions per flow, each at most ${saved.maxRuntimeMinutes || 'unlimited'} min; recording triggers read every ${saved.recordingPollSeconds} s`);
    res.json(await botLogSettingsResponse(prisma, saved));
  } catch (err) { next(err); }
});

const webhookSettingsResponse = (settings: WebhookSettings) => ({ ...settings, defaults: WEBHOOK_DEFAULTS, bounds: WEBHOOK_BOUNDS });

// GET /api/settings/webhooks - limits on the unauthenticated webhook route
settingsRoutes.get('/webhooks', requireAdmin, (_req: Request, res: Response) => {
  res.json(webhookSettingsResponse(webhookSettings()));
});

// PUT /api/settings/webhooks - applies to the next webhook call
settingsRoutes.put('/webhooks', requireAdmin, async (req: Request, res: Response, next) => {
  try {
    const body = req.body ?? {};
    if (typeof body.allowQuerySecret !== 'boolean') throw new AppError(400, 'allowQuerySecret must be true or false');
    const values: WebhookSettings = { ...WEBHOOK_DEFAULTS, allowQuerySecret: body.allowQuerySecret };
    for (const name of WEBHOOK_LIMITS) {
      if (!isValidWebhookSetting(name, body[name])) {
        const { min, max } = WEBHOOK_BOUNDS[name];
        throw new AppError(400, `${name} must be a whole number between ${min} and ${max}`);
      }
      values[name] = body[name];
    }
    const saved = await saveWebhookSettings(req.app.locals.prisma, values);
    console.log(`[Settings] Webhooks: body up to ${saved.bodyLimitKb} KB, ${saved.validPerMinute} valid / ${saved.failedPerMinute} failed calls per address and minute, ?secret= ${saved.allowQuerySecret ? 'accepted' : 'refused'}`);
    res.json(webhookSettingsResponse(saved));
  } catch (err) { next(err); }
});

export { settingsRoutes };
