import { createApp } from './app.js';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { PrismaClient } from './generated/prisma/client.js';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { ConnectionPool } from './ts-client/connection-pool.js';
import { BandwidthSampler } from './ts-client/bandwidth-sampler.js';
import { UserHistorySampler } from './ts-client/user-history-sampler.js';
import { ServerLifecycle } from './ts-client/server-lifecycle.js';
import { BotEngine } from './bot-engine/engine.js';
import { markExecutionsInterrupted } from './bot-engine/flow-runner.js';
import { EventSessionManager } from './console/event-sessions.js';
import { VoiceBotManager } from './voice/voice-bot-manager.js';
import { MusicCommandHandler } from './voice/music-command-handler.js';
import { config } from './config.js';
import { setYtCookieFile } from './voice/audio/youtube.js';
import { sweepStreamTempFiles } from './voice/streaming/video-download.js';
import { loadDebugFlags } from './utils/debug-flags.js';
import { issuedBeforeCutoff, loadSessionCutoff } from './utils/session-cutoff.js';
import { startScheduledRestartChecker } from './utils/scheduled-restart.js';
import { startBackupScheduler } from './utils/backups.js';
import { startUpdateChecker } from './utils/update-check.js';
import { startCpuSampler } from './utils/system-status.js';
import { captureConsole, rememberSecret } from './utils/recent-errors.js';
import { scanMusicLibrary } from './voice/audio/music-library-scan.js';
import { startPlayedSongCleanup } from './voice/audio/played-song-cleanup.js';
import { startJournalPruner } from './utils/connection-journal.js';
import { flushChangeLog, startChangeLogPruner } from './utils/change-log.js';
import { startBotLogPruner } from './utils/bot-log-retention.js';
import { startBulkUndoPruner } from './utils/bulk-undo.js';
import { startModerationPruner } from './utils/moderation-history.js';
import { startPortalChannelJob } from './utils/portal-channels.js';
import { startModerationJob } from './utils/moderation-job.js';
import { startTicketPruner } from './utils/tickets.js';
import { loadWebhookSettings } from './utils/webhook-settings.js';
import { TsLoginJournal } from './ts-client/ts-login-journal.js';
import { RaidProtectionService } from './utils/raid-protection.js';
import { RankSystemService } from './utils/rank-system.js';
import { TelegramBot } from './telegram/bot.js';
import { TelegramLinkCodes } from './telegram/link-codes.js';
import { TelegramChat } from './telegram/chat.js';
import { TelegramActions } from './telegram/actions.js';
import { GeoIpService } from './utils/geoip.js';
import { canonicalAddress, clientIpOfUpgrade, IpBanService } from './utils/ip-bans.js';
import { TsBanLookup } from './utils/ts-ip-ban.js';
import { startYtCookieChecker } from './utils/yt-cookie-check.js';
import { attachWsAudience, type UpgradeRequest } from './utils/ws-audience.js';
import { startGrantNarrowing } from './utils/vs-access.js';
import { startTemporaryGroupJob } from './utils/temporary-groups.js';
import { startSupportQueueJob } from './utils/support-queue.js';
import { loadRoleTable } from './utils/role-table.js';
import { runSteps } from './utils/run-steps.js';
import type { JwtPayload } from '@ts6/common';
import jwt from 'jsonwebtoken';
import fs from 'fs';
import path from 'path';

async function main() {
  rememberSecret(config.jwtSecret);
  rememberSecret(process.env.ENCRYPTION_KEY);
  captureConsole();

  // C1: JWT secret startup guard
  if (config.jwtSecret === 'dev-secret-change-me-in-production') {
    if (config.nodeEnv === 'production') {
      console.error('[FATAL] JWT_SECRET is set to the default value. Set a secure JWT_SECRET environment variable before running in production.');
      process.exit(1);
    }
    console.warn('[WARN] JWT_SECRET is using the default development value. Set JWT_SECRET in production!');
  }

  // Configure yt-dlp cookie file: env var takes priority, then saved file from data dir
  const cookiePath = process.env.YT_COOKIE_FILE;
  const savedCookiePath = path.resolve('data', 'yt-cookies.txt');
  if (cookiePath && fs.existsSync(cookiePath)) {
    setYtCookieFile(cookiePath);
    console.log(`[yt-dlp] Using cookie file (env): ${cookiePath}`);
  } else if (fs.existsSync(savedCookiePath)) {
    setYtCookieFile(savedCookiePath);
    console.log(`[yt-dlp] Using saved cookie file: ${savedCookiePath}`);
  } else if (cookiePath) {
    console.warn(`[yt-dlp] Cookie file not found: ${cookiePath}`);
  }

  // Remove any pre-downloaded video temp files left over from a crash/restart
  sweepStreamTempFiles();

  const adapter = new PrismaBetterSqlite3({ url: config.databaseUrl });
  const prisma = new PrismaClient({ adapter });
  // better-sqlite3 runs on the main thread: in the default journal mode every
  // write waits there for several fsyncs, which on a slow disk stalls music
  // bot playback. WAL + NORMAL commits without an fsync (crash-safe; a power
  // loss can only cost the last transactions).
  await prisma.$queryRawUnsafe('PRAGMA journal_mode = WAL');
  await prisma.$executeRawUnsafe('PRAGMA synchronous = NORMAL');
  await loadDebugFlags(prisma);
  await loadSessionCutoff(prisma);
  startScheduledRestartChecker(prisma);
  startUpdateChecker(prisma);
  startCpuSampler();
  startPlayedSongCleanup(prisma);
  startJournalPruner(prisma);
  startChangeLogPruner(prisma);
  startBotLogPruner(prisma);
  startBulkUndoPruner(prisma);
  startModerationPruner(prisma);
  startTicketPruner(prisma);
  await loadWebhookSettings(prisma);
  startYtCookieChecker();

  // Pick up audio files already sitting in MUSIC_DIR (e.g. a volume shared
  // with another app) without requiring a manual scan first - see
  // clusterzx/ts6-manager#79. Best-effort: never blocks startup.
  try {
    const serverConfigs = await prisma.tsServerConfig.findMany({ select: { id: true } });
    let totalAdded = 0;
    for (const { id } of serverConfigs) {
      const { added } = await scanMusicLibrary(prisma, id);
      totalAdded += added;
    }
    if (totalAdded > 0) {
      console.log(`[MusicLibrary] Startup scan added ${totalAdded} track(s) found in MUSIC_DIR`);
    }
  } catch (err: any) {
    console.warn(`[MusicLibrary] Startup scan failed: ${err.message}`);
  }

  const app = createApp();
  const server = createServer(app);

  // Node's own request timeout (five minutes for a request to arrive in full) is
  // off: middleware/request-timeout.ts applies the same limit per request, and
  // lets an authenticated file upload from a slow line take longer. The header
  // timeout (60 s) still covers connections that never finish their headers.
  server.requestTimeout = 0;

  // H3: WebSocket with JWT authentication
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    verifyClient: ({ req }, done) => {
      try {
        // A banned address gets no socket either (checked before the token: it is not worth a look).
        const bans = app.locals.ipBans as IpBanService | undefined;
        if (bans) {
          const ip = canonicalAddress(clientIpOfUpgrade(app, req));
          if (bans.isBlocked(ip)) {
            bans.noteBlocked(ip);
            return done(false, 403, 'Address blocked');
          }
        }
        const wsUrl = new URL(req.url!, `http://${req.headers.host}`);
        const token = wsUrl.searchParams.get('token');
        if (!token) return done(false, 401, 'Missing token');
        const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as JwtPayload;
        if (issuedBeforeCutoff((payload as { iat?: number }).iat)) return done(false, 401, 'Invalid token');
        // Who the socket belongs to: ws-audience.ts decides from it which events the socket receives.
        (req as UpgradeRequest).wsUserId = payload.id;
        done(true);
      } catch {
        done(false, 401, 'Invalid token');
      }
    },
  });

  // Initialize TS connection pool
  const connectionPool = new ConnectionPool(prisma);
  await connectionPool.initialize();
  // After the pool: a scheduled backup can take TeamSpeak snapshots through it.
  startBackupScheduler(prisma, connectionPool);

  // Make services available via app.locals
  app.locals.prisma = prisma;
  app.locals.connectionPool = connectionPool;
  // Where an address is, for the connection journal's country column: a database file on this machine.
  const geoIp = new GeoIpService(prisma);
  app.locals.geoIp = geoIp;
  geoIp.start().catch((err) => console.error(`[GeoIP] Could not start, addresses are shown without a country: ${err.message}`));
  // Addresses the web interface turns away (and the ban lists of the TeamSpeak servers, for the journal's badges).
  // Started before the listener opens, so no request gets in ahead of the list.
  // The roles as the admin set them up, loaded before the listener opens like the ban list below.
  await loadRoleTable(prisma);
  const ipBans = new IpBanService(prisma, app, wss, geoIp);
  app.locals.ipBans = ipBans;
  app.locals.tsBanLookup = new TsBanLookup(connectionPool);
  await ipBans.start();
  const bandwidthSampler = new BandwidthSampler(connectionPool, prisma);
  app.locals.bandwidthSampler = bandwidthSampler;
  const userHistorySampler = new UserHistorySampler(connectionPool, prisma);
  app.locals.userHistorySampler = userHistorySampler;
  // The long-term bandwidth and ping history is rolled up from the readings
  // BandwidthSampler already takes; wired before either sampler starts, so no
  // reading of the first pass is missed.
  bandwidthSampler.setMetricSink(userHistorySampler);
  app.locals.wss = wss;
  // Which events each WebSocket gets depends on its user's role and server access (see utils/ws-audience.ts).
  const wsAudience = attachWsAudience(wss, prisma);
  // Grants from before access per virtual server get their virtual servers once the server list is readable.
  const grantNarrowing = startGrantNarrowing(prisma, connectionPool);
  // Takes temporary server groups away once they expire; its first pass catches up on what expired while the backend was down.
  const temporaryGroups = startTemporaryGroupJob(prisma, connectionPool);
  // Moderation: TeamSpeak's complaints become cases, and warned clients who were offline get their message.
  const moderation = startModerationJob(prisma, connectionPool);
  // Self-service portal: when somebody was last in an own channel, and deleting empty ones where the admin wants that.
  const portalChannels = startPortalChannelJob(prisma, connectionPool);
  // Support queues: reads the client list every few seconds and moves each case along.
  const supportQueues = startSupportQueueJob(prisma, connectionPool);
  // The query console's live events: one shared SSH listener per virtual server, opened when an admin starts listening.
  const consoleEvents = new EventSessionManager(prisma, connectionPool);
  app.locals.consoleEvents = consoleEvents;

  // Initialize Bot Engine
  // Nothing runs yet, so an execution still 'running' was cut off with the previous process (a crash, a kill).
  await markExecutionsInterrupted(prisma, 'Interrupted by a backend restart', connectionPool);
  const botEngine = new BotEngine(prisma, connectionPool, wss, app);
  app.locals.botEngine = botEngine;

  // Initialize Voice Bot Manager (Music Bots)
  const voiceBotManager = new VoiceBotManager(prisma, wss, connectionPool);
  app.locals.voiceBotManager = voiceBotManager;
  await voiceBotManager.start();

  // The TeamSpeak side of the connection journal: one row per client connection, from SSH
  // events or from polling. Needs the voice bot manager to tell its own bots from people.
  // Raid protection (R15) judges the joins the journal records; it is built right after the journal it reads from.
  let raidProtection: RaidProtectionService | null = null;
  const tsLoginJournal = new TsLoginJournal({
    prisma, pool: connectionPool, ownBotUids: () => voiceBotManager.ownIdentityUids(), geo: geoIp,
    onJoin: (configId, sid, join) => raidProtection?.onJoin(configId, sid, join),
    onWatchStart: (configId, sid) => raidProtection?.onWatchStart(configId, sid),
  });
  app.locals.tsLoginJournal = tsLoginJournal;
  const raid = new RaidProtectionService({ prisma, pool: connectionPool, ownBotUids: () => voiceBotManager.ownIdentityUids(), journalStatus: () => tsLoginJournal.status() });
  raidProtection = raid;
  app.locals.raidProtection = raid;
  // Rank system (roadmap #38/#39): one client list per tick on every virtual server where it is switched on.
  const rankSystem = new RankSystemService({ prisma, pool: connectionPool });
  botEngine.setRankSystem(rankSystem);
  app.locals.rankSystem = rankSystem;

  // One place that tells everything holding per-connection state (pool, flows,
  // SSH sessions, music bots, console listeners, samplers, the connection journal) when a server
  // connection is created, edited or deleted - so none of it needs a restart.
  app.locals.serverLifecycle = new ServerLifecycle({
    pool: connectionPool,
    botEngine,
    voiceBots: voiceBotManager,
    consoleEvents,
    bandwidthSampler,
    loginJournal: tsLoginJournal,
  });

  // Wire VoiceBotManager into BotEngine for voice action nodes in flows
  botEngine.setVoiceBotManager(voiceBotManager);
  // Only now: a flow may use a music bot from its first trigger on, and so may an execution going on after its Delay.
  await botEngine.start();
  await botEngine.resumeWaitingExecutions();

  // Wire Music Command Handler for text-based music bot control (!radio, !play, etc.)
  // Listens directly on each VoiceBot's TS3 connection (no SSH needed)
  const musicCommandHandler = new MusicCommandHandler(prisma, voiceBotManager);
  voiceBotManager.setMusicCommandHandler(musicCommandHandler);

  // Start measuring bandwidth/ping for every running virtual server right
  // away, so the dashboard charts already have a full window of history the
  // first time anyone opens them. Deliberately not awaited: its first pass
  // talks to every configured TeamSpeak server, and an unreachable one would
  // otherwise hold up the HTTP listener. Failures are handled inside.
  void bandwidthSampler.start();

  // The long-term user-count history for Statistics -> History. Same reasoning
  // for not awaiting it: its first tick asks every configured server.
  void userHistorySampler.start();

  // Before the journal: windows rebuilt from its rows and open incidents loaded, so the first joins are judged in context.
  await raid.start();
  // The connection journal's TeamSpeak side. Also not awaited: its first pass asks every connection.
  void tsLoginJournal.start();
  await rankSystem.start();
  // The Telegram bot (issue #506), if switched on. Not awaited beyond reading its settings: it talks to Telegram in its own loop.
  const telegramCodes = new TelegramLinkCodes();
  const telegramChat = new TelegramChat(prisma, new TelegramActions(prisma, connectionPool));
  const telegramBot = new TelegramBot({ prisma, codes: telegramCodes, chat: telegramChat });
  app.locals.telegramCodes = telegramCodes;
  app.locals.telegramBot = telegramBot;
  await telegramBot.start();

  server.listen(config.port, () => {
    console.log(`[TS6 Orbit] Backend running on http://localhost:${config.port}`);
    console.log(`[TS6 Orbit] WebSocket available at ws://localhost:${config.port}/ws`);
    console.log(`[TS6 Orbit] Environment: ${config.nodeEnv}`);
  });

  // Graceful shutdown. A step that fails does not keep the later ones from saving what they hold.
  const shutdown = async () => {
    console.log('\n[TS6 Orbit] Shutting down...');
    const history = app.locals.userHistorySampler as UserHistorySampler;
    const ok = await runSteps('[TS6 Orbit] Shutdown', {
      // First: flow executions finishing during its grace period still need the music bots and connections they act with.
      'bot flows': () => botEngine.destroy(),
      // Ends the streams and says `quit` to TeamSpeak for each listener, instead of dropping the connections.
      'console events': () => consoleEvents.destroy(),
      // Stops listening; sessions stay open in the database, the next start finds them again.
      'login journal': () => tsLoginJournal.destroy(),
      'raid protection': () => raid.stop(),
      'rank system': () => rankSystem.stop(),
      'Telegram bot': () => telegramBot.stop(),
      GeoIP: () => geoIp.destroy(),
      'IP bans': () => ipBans.destroy(),
      'music bots': () => voiceBotManager.stopAll(),
      'bandwidth samples': () => (app.locals.bandwidthSampler as BandwidthSampler).destroy(),
      'user history': () => history.destroy(),
      // The bandwidth/ping windows still being filled are written out now;
      // after the database connection is closed there would be no way to.
      'writing the user history': () => history.flush(),
      // A removal in progress finishes (and writes its change-log row) before the batch is flushed.
      'temporary groups': () => temporaryGroups.stop(),
      'support queues': () => supportQueues.stop(),
      moderation: () => moderation.stop(),
      'portal channels': () => portalChannels.stop(),
      // Change-log rows still waiting for their batch.
      'writing the change log': () => flushChangeLog(prisma),
      connections: () => connectionPool.destroy(),
      'live updates': () => { wsAudience.stop(); grantNarrowing.stop(); wss.close(); server.close(); },
      database: () => prisma.$disconnect(),
    });
    process.exit(ok ? 0 : 1);
  };

  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
