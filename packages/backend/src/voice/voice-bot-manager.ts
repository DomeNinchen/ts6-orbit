import { EventEmitter } from 'events';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { WebSocketServer } from 'ws';
import { VoiceBot, botAlreadyStarting, type VoiceBotConfig, type VoiceBotStatus } from './voice-bot.js';
import { generateIdentityAsync, restoreIdentity, securityLevelOf, type IdentityData } from './tslib/index.js';
import { Worker } from 'worker_threads';
import { fileURLToPath } from 'url';
import path from 'path';
import type { QueueItem } from './playlist/queue.js';
import type { MusicCommandHandler } from './music-command-handler.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { UNDECRYPTABLE_HINT, decryptOrNull, encrypt } from '../utils/crypto.js';
import { getStreamDefaults, getVideoStreamLimit } from '../utils/stream-defaults.js';
import { SidecarClient } from './streaming/sidecar-client.js';
import { LoudnessBackfill, LoudnessStore } from './audio/loudness.js';
import { musicAudience, sendToAudience } from '../utils/ws-audience.js';
import { AppError } from '../middleware/error-handler.js';
import { virtualServerOfPort } from '../utils/vs-access.js';
import { loadBlocklist, songFacts, stationFacts } from './music-blocklist.js';
import { IDENTITY_RAISE_MAX_LEVEL, type BotConnectionInfo, type BotFailureKind, type ClientPlatform, type IdentityRaiseStatus } from '@ts6/common';

/** H8: a bot identity is stored encrypted, bigints as strings. */
const encryptIdentity = (identity: IdentityData): string =>
  encrypt(JSON.stringify(identity, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)));

/** Thrown for a request the current state does not allow (a raise already running, a level out of range). */
export class IdentityRaiseError extends Error {
  constructor(message: string, readonly status: 400 | 409) { super(message); }
}

const PROGRESS_INTERVAL_MS = 1000;
const MAX_RECONNECT_ATTEMPTS = 10;
const MAX_RECONNECT_DELAY_MS = 30000;
const RECONNECT_GRACE_PERIOD_MS = 5000;
/** The pause between attempts of a bot with keepReconnecting, once the quick ones are used up. */
const KEEP_RECONNECT_DELAY_MS = 300000;
/** Refusals that pass by themselves: final for other bots, tried again slowly with keepReconnecting. */
const PASSING_REFUSALS: readonly (BotFailureKind | null)[] = ['serverFull', 'clones'];
// The server's flood protection (reported as a "ban") lifts by itself, but every
// further attempt - refused ones too - counts against its limit: retrying every
// 6 s never got through in 5 minutes, retrying every 30 s did after about 90 s.
// So it gets a much slower back-off than an ordinary failed connect, and the
// bots of one server take turns (several refused bots retrying at the same
// moment kept each other blocked: 5 of 8 bots were still out after 7 minutes).
const FLOOD_RECONNECT_BASE_MS = 30000;
const FLOOD_RECONNECT_MAX_MS = 300000;
const FLOOD_ATTEMPT_SPACING_MS = 30000;

interface ReconnectState {
  attempts: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** When the pending timer fires (epoch ms); null while an attempt runs */
  nextAttemptAt: number | null;
  /** An attempt is under way (its grace pause included): it counts as scheduled, nothing else may be planned beside it */
  running: boolean;
}

export class VoiceBotManager extends EventEmitter {
  private bots = new Map<number, VoiceBot>();
  /** Bots left out at start because their stored identity was encrypted with another key. */
  private unreadableIdentity = new Set<number>();
  private progressTimers = new Map<number, ReturnType<typeof setInterval>>();
  private reconnectState = new Map<number, ReconnectState>();
  // Per server (host:port), the earliest time the next flood-refused bot may try again
  private floodNextSlot = new Map<string, number>();
  // Bots whose automatic attempts ran out. Kept until the bot is started,
  // stopped or removed: that is what makes giving up final (a disconnect event
  // after the last attempt must not begin a new round). The reason is read from
  // the bot when asked for, not stored here: for an unresolvable host the
  // disconnect event that triggers the give-up fires before start() has noted why.
  private gaveUp = new Set<number>();
  // Video streams that currently have nobody watching: since when, and the
  // timer that ends each. Both exist only while such a stream is running.
  private videoEmptySince = new Map<number, number>();
  private videoIdleTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private musicCmdHandler: MusicCommandHandler | null = null;
  readonly loudness: LoudnessStore;
  readonly loudnessBackfill: LoudnessBackfill;

  constructor(
    private prisma: PrismaClient,
    private wss: WebSocketServer,
    private pool: ConnectionPool,
  ) {
    super();
    this.loudness = new LoudnessStore(prisma);
    this.loudnessBackfill = new LoudnessBackfill(prisma, this.loudness);
  }

  /** What a bot of this server connection uses for the few things only WebQuery can do (group lookups, description). */
  private webQueryFor(serverConfigId: number): () => WebQueryClient | null {
    return () => this.pool.tryGetClient(serverConfigId);
  }

  /**
   * The server connection's host was edited: bots that are loaded take the new
   * one. A bot that is connected stays where it is until its next (re)connect -
   * nothing can move a live voice connection to another server.
   */
  async syncServerHost(configId: number): Promise<void> {
    const server = await this.prisma.tsServerConfig.findUnique({ where: { id: configId }, select: { host: true } });
    if (!server) return;
    for (const bot of this.bots.values()) {
      if (bot.currentConfig.serverConfigId === configId) bot.updateConfig({ serverHost: server.host });
    }
  }

  /**
   * The server connection is gone (its database rows with it): stops and forgets
   * every bot that was loaded for it. Does not touch the database, which has
   * already cascaded; going through removeBot would fail on the missing rows.
   */
  async dropServerBots(configId: number): Promise<void> {
    const ids = [...this.bots.entries()]
      .filter(([, bot]) => bot.currentConfig.serverConfigId === configId)
      .map(([id]) => id);
    for (const id of ids) {
      this.clearReconnect(id);
      const bot = this.bots.get(id);
      this.stopProgressBroadcast(id);
      this.musicCmdHandler?.unregisterBot(id);
      this.bots.delete(id);
      // Also when it is stopped: a Start may be waiting for the old connection to end
      if (bot) {
        await bot.stop().catch((err: any) => console.warn(`[VoiceBotManager] Bot ${id}: stopping it for a deleted server connection failed: ${err.message}`));
      }
    }
    if (ids.length > 0) {
      console.log(`[VoiceBotManager] Stopped ${ids.length} music bot(s) of deleted server connection ${configId}`);
    }
  }

  /** The running !voteskip vote of a bot, for its playback state; null when there is none. */
  getVoteSkipStatus(id: number): { votes: number; needed: number; vetoed: boolean } | null {
    const bot = this.bots.get(id);
    return bot && this.musicCmdHandler ? this.musicCmdHandler.voteSkipStatus(id, bot) : null;
  }

  setMusicCommandHandler(handler: MusicCommandHandler): void {
    this.musicCmdHandler = handler;
    // Register all existing bots
    for (const [id, bot] of this.bots) {
      handler.registerBot(id, bot);
    }
  }

  async start(): Promise<void> {
    const dbBots = await this.prisma.musicBot.findMany({
      include: { serverConfig: true },
    });

    console.log(`[VoiceBotManager] Loading ${dbBots.length} music bot(s)...`);
    // Streams an earlier run left behind (a crash) would play on in the sidecar's container, unseen by anyone
    if (process.env.SIDECAR_URL) new SidecarClient(process.env.SIDECAR_URL).closeAllStreams().catch(() => { /* not up yet, or older than 4.1.0 */ });

    for (const dbBot of dbBots) {
      let identity: IdentityData | undefined;
      if (dbBot.identityData) {
        // H8: Decrypt identity data before parsing. Without it the bot is left out, not given a new
        // identity: a new one would be a different TeamSpeak client, and the stored one would be lost.
        const plain = decryptOrNull(dbBot.identityData, `The TeamSpeak identity of music bot ${dbBot.id} ("${dbBot.name}")`, 'The bot is not loaded until the key it was stored with is back; its stored identity is kept.');
        if (plain === null) {
          this.unreadableIdentity.add(dbBot.id);
          continue;
        }
        const parsed = JSON.parse(plain);
        // Reconstruct KeyObjects from serialized scalar data
        identity = restoreIdentity(parsed);
      }
      const config: VoiceBotConfig = {
        id: dbBot.id,
        serverConfigId: dbBot.serverConfigId,
        name: dbBot.name,
        serverHost: dbBot.serverConfig.host,
        serverPort: dbBot.voicePort ?? 9987,
        nickname: dbBot.nickname,
        serverPassword: dbBot.serverPassword ?? undefined,
        defaultChannel: dbBot.defaultChannel ?? undefined,
        channelPassword: dbBot.channelPassword ?? undefined,
        volume: dbBot.volume,
        identity,
        sidecarBinaryPath: process.env.SIDECAR_BINARY_PATH,
        sidecarPort: (dbBot as any).sidecarPort ?? 9800,
        descriptionTemplate: dbBot.descriptionTemplate ?? undefined,
        idlePauseMinutes: dbBot.idlePauseMinutes,
      keepReconnecting: dbBot.keepReconnecting,
        normalizeLoudness: dbBot.normalizeLoudness,
        loudnessTargetLufs: dbBot.loudnessTargetLufs,
        clientPlatform: dbBot.clientPlatform as ClientPlatform,
        avatarImage: dbBot.avatarData
          ? { data: Buffer.from(dbBot.avatarData), mimeType: dbBot.avatarMimeType || 'image/png' }
          : undefined,
        getWebQuery: this.webQueryFor(dbBot.serverConfigId),
      };

      const bot = this.createBotInstance(config);
      this.bots.set(dbBot.id, bot);
      bot.queue.setFair(dbBot.fairQueue);

      if (dbBot.autoStart) {
        bot.start().catch((err) => {
          console.error(`[VoiceBotManager] Auto-start failed for bot ${dbBot.id}: ${err.message}`);
        });
      }
    }
    // Measures what the library still lacks, a minute after start so it does not compete with the bots connecting
    setTimeout(() => this.loudnessBackfill.start(), 60_000).unref();
  }

  /**
   * The client IDs of this app's other bots that are connected to the same
   * voice server: they are voice clients like anybody else, so only this
   * knowledge tells a bot that they are not company.
   */
  private otherBotClientIds(botId: number): ReadonlySet<number> {
    const me = this.bots.get(botId)?.currentConfig;
    const ids = new Set<number>();
    if (!me) return ids;
    for (const [id, other] of this.bots) {
      if (id === botId) continue;
      const cfg = other.currentConfig;
      if (cfg.serverConfigId !== me.serverConfigId || cfg.serverPort !== me.serverPort) continue;
      // A stopped bot keeps its last client ID, which a person may hold by now
      if (other.status === 'stopped' || other.status === 'starting' || other.status === 'error') continue;
      const clid = other.ts3ClientId;
      if (clid) ids.add(clid);
    }
    return ids;
  }

  private createBotInstance(config: VoiceBotConfig): VoiceBot {
    config.getVirtualServerId = () => virtualServerOfPort(this.pool, config.serverConfigId, config.serverPort);
    config.getOtherBotClientIds = () => this.otherBotClientIds(config.id);
    config.getLoudnessFilter = (item, targetLufs) => this.loudness.filterFor(item, targetLufs);
    config.getVideoStreamLimits = async () => ({
      total: await getVideoStreamLimit(this.prisma),
      perServer: (await getStreamDefaults(this.prisma, config.serverConfigId)).maxStreams,
    });
    config.getMaxVideoMinutes = async () => (await getStreamDefaults(this.prisma, config.serverConfigId)).maxVideoMinutes;
    config.getLiveSettings = async () => {
      const { liveAudioEnabled, liveVideoEnabled, liveMaxMinutes } = await getStreamDefaults(this.prisma, config.serverConfigId);
      return { liveAudioEnabled, liveVideoEnabled, liveMaxMinutes };
    };
    // Every event of this bot goes to the users who may see this bot: admins, and the music roles granted its server connection.
    const broadcast = (type: string, payload: object) => sendToAudience(this.wss, type, payload, musicAudience(config.serverConfigId, config.serverPort));
    const bot = new VoiceBot(config);

    bot.on('statusChange', (status: VoiceBotStatus) => {
      broadcast('music:bot:status', { botId: config.id, status });

      if (status === 'playing') {
        this.startProgressBroadcast(config.id);
      } else {
        this.stopProgressBroadcast(config.id);
      }
    });

    // Fires once per successful connect (manual Start, autoStart at boot,
    // or an automatic reconnect) - unlike 'statusChange', which also reports
    // 'connected' every time playback simply returns to idle (track end,
    // Stop, a failed play), so autoplay can't hook into that one without
    // re-triggering on every song that finishes.
    bot.on('connected', () => {
      // Connected by whatever route (Start, restart, boot): nothing is given up on or retried any more
      this.clearReconnect(config.id);
      this.runAutoplayOnConnect(config.id, bot).catch((err) => {
        console.error(`[VoiceBotManager] Bot ${config.id}: autoplay-on-connect failed: ${err.message}`);
      });
    });

    bot.on('error', (err: Error) => {
      console.error(`[VoiceBotManager] Bot ${config.id} error: ${err.message}`);
    });

    bot.on('nowPlaying', (item: QueueItem) => {
      const progress = bot.playbackProgress;
      broadcast('music:bot:nowPlaying', {
        botId: config.id,
        song: { id: item.id, title: item.title, artist: item.artist, duration: item.duration, source: item.source },
        progress: progress ? { position: progress.position, duration: progress.duration } : null,
      });
    });

    bot.on('trackEnd', (item: QueueItem | null) => {
      broadcast('music:bot:trackEnd', { botId: config.id, songId: item?.id ?? null });
    });

    // Offline or time limit: the people in the channel hear the sound stop, so they also get the reason
    bot.on('liveEnded', (item: QueueItem, reason: string) => {
      broadcast('music:bot:liveEnded', { botId: config.id, songId: item.id, title: item.title, reason });
      try { bot.sendChannelMessage(`${reason}: ${item.title}`); } catch (err: any) {
        console.error(`[VoiceBotManager] Bot ${config.id}: could not post the live-end notice: ${err.message}`);
      }
    });

    bot.on('volumeChange', (volume: number) => {
      broadcast('music:bot:volumeChange', { botId: config.id, volume });
    });

    bot.on('metadataChange', (item: QueueItem) => {
      broadcast('music:bot:nowPlaying', {
        botId: config.id,
        song: { id: item.id, title: item.title, artist: item.artist, duration: item.duration, source: item.source },
        progress: null,
      });
    });

    bot.on('disconnected', () => {
      // A fatal error (banned, ...) tears the connection down half a second
      // after it is reported - that disconnect is the end of the story, not a
      // dropped connection to retry (see the 'fatalError' handler below).
      if (!bot.manuallyStopped && !this.refusedForGood(bot)) {
        console.log(`[VoiceBotManager] Bot ${config.id}: unexpected disconnect, scheduling reconnect`);
        this.scheduleReconnect(config.id);
      }
    });

    // Video streaming events
    bot.on('videoStreamStarted', (data: any) => {
      broadcast('music:bot:videoStreamStarted', { botId: config.id, ...data });
      // Nobody has had the chance to join yet: the clock for an unwatched stream starts here
      this.evaluateVideoIdleStop(config.id);
    });

    bot.on('videoStreamStopped', () => {
      broadcast('music:bot:videoStreamStopped', { botId: config.id });
      this.evaluateVideoIdleStop(config.id);
    });

    bot.on('videoViewerJoined', (viewer: any) => {
      broadcast('music:bot:videoViewerJoined', { botId: config.id, viewer });
      this.evaluateVideoIdleStop(config.id);
    });

    bot.on('videoViewerLeft', (clid: number) => {
      broadcast('music:bot:videoViewerLeft', { botId: config.id, clid });
      this.evaluateVideoIdleStop(config.id);
    });

    bot.on('videoSourceChanged', (source: string) => {
      broadcast('music:bot:videoSourceChanged', { botId: config.id, source });
    });

    bot.on('fatalError', (msg: string) => {
      // Not final for this bot: the disconnect that follows plans the next attempt
      if (!this.refusedForGood(bot)) return;
      console.error(`[VoiceBotManager] Bot ${config.id}: fatal error — ${msg}. No reconnect.`);
      this.clearReconnect(config.id);
      broadcast('music:bot:error', { botId: config.id, error: msg });
    });

    // Register for music text commands
    if (this.musicCmdHandler) {
      this.musicCmdHandler.registerBot(config.id, bot);
    }

    return bot;
  }

  async createBot(data: {
    name: string;
    serverConfigId: number;
    nickname?: string;
    serverPassword?: string;
    defaultChannel?: string;
    channelPassword?: string;
    voicePort?: number;
    volume?: number;
    autoStart?: boolean;
    descriptionTemplate?: string;
    autoplayMode?: string;
    autoplaySongId?: number;
    autoplayRadioStationId?: number;
    idlePauseMinutes?: number;
    voteSkipEnabled?: boolean;
    voteSkipPercent?: number;
    voteSkipMinVotes?: number;
    voteSkipHint?: boolean;
    fairQueue?: boolean;
    keepReconnecting?: boolean;
    normalizeLoudness?: boolean;
    loudnessTargetLufs?: number;
    clientPlatform?: ClientPlatform;
    requestLimitCount?: number;
    requestLimitMinutes?: number;
    requestQueueMax?: number;
    requestExemptGroups?: string;
    /** Imported identity (#552); without it one is generated. */
    /** Avatar of the bot it was duplicated from (#545). */
    avatar?: { data: Uint8Array<ArrayBuffer>; mimeType: string };
    identity?: IdentityData;
  }): Promise<{ id: number }> {
    // Enforce bot limit
    const limitSetting = await this.prisma.appSetting.findUnique({ where: { key: 'max_music_bots' } });
    const limit = Number.parseInt(limitSetting?.value ?? '10') || 10;
    const currentCount = await this.prisma.musicBot.count();
    if (currentCount >= limit) {
      throw new AppError(409, `Music bot limit reached (${limit}). Adjust the limit in Settings.`);
    }

    // An imported identity (#552) as it is; otherwise one with a security level high enough for most
    // servers (default minimum is 8, many use 21+), made in a worker thread (about 5 s of SHA1 brute-force, now and then 30)
    const identity = data.identity ?? await generateIdentityAsync(23);
    const identityData = encryptIdentity(identity);

    // Get server config for host
    const serverConfig = await this.prisma.tsServerConfig.findUnique({ where: { id: data.serverConfigId } });
    if (!serverConfig) throw new AppError(404, 'Server config not found');

    const dbBot = await this.prisma.musicBot.create({
      data: {
        name: data.name,
        serverConfigId: data.serverConfigId,
        nickname: data.nickname ?? 'MusicBot',
        serverPassword: data.serverPassword,
        defaultChannel: data.defaultChannel,
        channelPassword: data.channelPassword,
        voicePort: data.voicePort ?? 9987,
        volume: data.volume ?? 50,
        autoStart: data.autoStart ?? false,
        identityData,
        descriptionTemplate: data.descriptionTemplate,
        autoplayMode: data.autoplayMode ?? 'none',
        autoplaySongId: data.autoplayMode === 'song' ? data.autoplaySongId : undefined,
        autoplayRadioStationId: data.autoplayMode === 'radio' ? data.autoplayRadioStationId : undefined,
        idlePauseMinutes: data.idlePauseMinutes ?? 0,
        voteSkipEnabled: data.voteSkipEnabled,
        voteSkipPercent: data.voteSkipPercent,
        voteSkipMinVotes: data.voteSkipMinVotes,
        voteSkipHint: data.voteSkipHint,
        fairQueue: data.fairQueue,
        keepReconnecting: data.keepReconnecting,
        normalizeLoudness: data.normalizeLoudness,
        loudnessTargetLufs: data.loudnessTargetLufs,
        clientPlatform: data.clientPlatform,
        requestLimitCount: data.requestLimitCount,
        requestLimitMinutes: data.requestLimitMinutes,
        requestQueueMax: data.requestQueueMax,
        requestExemptGroups: data.requestExemptGroups,
        avatarData: data.avatar?.data,
        avatarMimeType: data.avatar?.mimeType,
      },
    });

    const config: VoiceBotConfig = {
      id: dbBot.id,
      serverConfigId: data.serverConfigId,
      name: dbBot.name,
      serverHost: serverConfig.host,
      serverPort: dbBot.voicePort ?? 9987,
      nickname: dbBot.nickname,
      serverPassword: dbBot.serverPassword ?? undefined,
      defaultChannel: dbBot.defaultChannel ?? undefined,
      channelPassword: dbBot.channelPassword ?? undefined,
      volume: dbBot.volume,
      identity,
      sidecarBinaryPath: process.env.SIDECAR_BINARY_PATH,
      sidecarPort: 9800,
      descriptionTemplate: dbBot.descriptionTemplate ?? undefined,
      idlePauseMinutes: dbBot.idlePauseMinutes,
      keepReconnecting: dbBot.keepReconnecting,
      normalizeLoudness: dbBot.normalizeLoudness,
      loudnessTargetLufs: dbBot.loudnessTargetLufs,
      clientPlatform: dbBot.clientPlatform as ClientPlatform,
      avatarImage: data.avatar ? { data: Buffer.from(data.avatar.data), mimeType: data.avatar.mimeType } : undefined,
      getWebQuery: this.webQueryFor(data.serverConfigId),
    };

    const bot = this.createBotInstance(config);
    this.bots.set(dbBot.id, bot);
    bot.queue.setFair(dbBot.fairQueue);

    return { id: dbBot.id };
  }

  getBot(id: number): VoiceBot | undefined {
    return this.bots.get(id);
  }

  /**
   * The unique ID (client_unique_identifier) TeamSpeak shows for this bot - the
   * only part of its identity that may leave the backend; the identity itself
   * holds the private key. null for a bot without a stored identity: it
   * connects with a throwaway one each time, so there is no ID worth showing.
   */
  getIdentityUid(id: number): string | null {
    return this.bots.get(id)?.currentConfig.identity?.uid ?? null;
  }

  /** Security level of the bot's stored identity (#552); null without one. */
  getIdentityLevel(id: number): number | null {
    const identity = this.bots.get(id)?.currentConfig.identity;
    return identity ? securityLevelOf(identity) : null;
  }

  /**
   * Store a new identity for a bot and use it from its next connect on (#552). A
   * connected bot stays connected with the old one until then. The unique ID's
   * groups and permissions are not carried over - that is the admin's business.
   */
  async replaceIdentity(id: number, identity: IdentityData): Promise<void> {
    if (!this.bots.get(id)) throw new AppError(404, `Music bot ${id} not found`);
    if (this.identityRaise?.botId === id) throw new IdentityRaiseError('The security level of this bot is being raised; cancel that first', 409);
    await this.saveIdentity(id, identity);
    this.lastRaiseOutcome.delete(id);
  }

  private async saveIdentity(id: number, identity: IdentityData): Promise<void> {
    await this.prisma.musicBot.update({ where: { id }, data: { identityData: encryptIdentity(identity) } });
    this.bots.get(id)?.updateConfig({ identity });
  }

  // #552: raising a security level by hand. One at a time per instance (his decision): each takes a CPU core.
  private identityRaise: { botId: number; target: number; startedAt: string; worker: Worker; saving: Promise<void> } | null = null;
  private lastRaiseOutcome = new Map<number, 'reached' | 'cancelled' | 'failed'>();

  getIdentityRaiseStatus(id: number): IdentityRaiseStatus {
    const run = this.identityRaise?.botId === id ? this.identityRaise : null;
    return {
      runningBotId: this.identityRaise?.botId ?? null,
      level: this.getIdentityLevel(id) ?? 0,
      target: run?.target ?? null,
      startedAt: run?.startedAt ?? null,
      lastOutcome: this.lastRaiseOutcome.get(id) ?? null,
    };
  }

  /**
   * Start raising the bot's security level to target in a worker thread. Every
   * better level found is saved at once (same unique ID, another key offset), so
   * cancelling keeps what was reached; it is used from the bot's next connect on.
   */
  startIdentityRaise(id: number, target: number): IdentityRaiseStatus {
    const bot = this.bots.get(id);
    const identity = bot?.currentConfig.identity;
    if (!bot || !identity) throw new IdentityRaiseError('This bot has no stored identity', 400);
    if (this.identityRaise) throw new IdentityRaiseError(`Another bot's security level is being raised (bot ${this.identityRaise.botId}); only one runs at a time`, 409);
    const level = securityLevelOf(identity);
    if (!Number.isInteger(target) || target <= level || target > IDENTITY_RAISE_MAX_LEVEL) {
      throw new IdentityRaiseError(`The target level must be a whole number above the current level ${level} and at most ${IDENTITY_RAISE_MAX_LEVEL}`, 400);
    }

    const worker = new Worker(path.join(path.dirname(fileURLToPath(import.meta.url)), 'tslib', 'identity-raise-worker.js'), {
      workerData: { publicKeyString: identity.publicKeyString, keyOffset: identity.keyOffset.toString(), target },
    });
    worker.unref(); // a backend shutdown does not wait for it; every level reached is saved already
    const run = { botId: id, target, startedAt: new Date().toISOString(), worker, saving: Promise.resolve() };
    this.identityRaise = run;
    this.lastRaiseOutcome.delete(id);

    const end = (outcome: 'reached' | 'cancelled' | 'failed') => {
      if (this.identityRaise !== run) return;
      this.identityRaise = null;
      // After the last save, so a finished raise never reports a level that is not stored yet
      void run.saving.then(() => this.lastRaiseOutcome.set(id, outcome));
    };
    worker.on('message', (msg: { offset: string; level?: number; done?: boolean }) => {
      const current = this.bots.get(id)?.currentConfig.identity;
      if (current && current.publicKeyString === identity.publicKeyString) {
        const raised = { ...current, keyOffset: BigInt(msg.offset) };
        if (securityLevelOf(raised) > securityLevelOf(current)) {
          run.saving = run.saving.then(() => this.saveIdentity(id, raised)).catch((err) => {
            console.error(`[VoiceBotManager] Saving the raised identity of bot ${id} failed: ${err.message}`);
          });
        }
      }
      if (msg.done) {
        end('reached');
        void worker.terminate();
      }
    });
    worker.on('error', (err) => {
      console.error(`[VoiceBotManager] Raising the security level of bot ${id} failed: ${err.message}`);
      end('failed');
    });
    worker.on('exit', () => end('failed'));
    console.log(`[VoiceBotManager] Raising the security level of bot ${id} from ${level} to ${target}`);
    return this.getIdentityRaiseStatus(id);
  }

  /** Stop a running raise; the best level reached so far stays saved. */
  async cancelIdentityRaise(id: number): Promise<IdentityRaiseStatus> {
    const run = this.identityRaise;
    if (run?.botId === id) {
      this.identityRaise = null;
      await run.worker.terminate();
      await run.saving;
      this.lastRaiseOutcome.set(id, 'cancelled');
      console.log(`[VoiceBotManager] Raising the security level of bot ${id} cancelled at level ${this.getIdentityLevel(id)}`);
    }
    return this.getIdentityRaiseStatus(id);
  }

  /**
   * Every unique ID one of this app's bots has, stored or in use right now - what
   * tells a bot from a person in a client list. A bot without a stored identity
   * has a different one each time it connects, so the live one counts too.
   */
  /** After the "Stream Audio Debug" switch changed: every bot's sidecar takes it at once. */
  async pushSidecarDebug(): Promise<void> {
    await Promise.all([...this.bots.values()].map((bot) => bot.pushSidecarDebug()));
  }

  ownIdentityUids(): Set<string> {
    const uids = new Set<string>();
    for (const bot of this.bots.values()) {
      const stored = bot.currentConfig.identity?.uid;
      if (stored) uids.add(stored);
      const live = bot.liveIdentityUid;
      if (live) uids.add(live);
    }
    return uids;
  }

  async removeBot(id: number): Promise<void> {
    this.clearReconnect(id);
    await this.cancelIdentityRaise(id);
    this.lastRaiseOutcome.delete(id);
    const bot = this.bots.get(id);
    // Also when it is stopped: a Start may be waiting for the old connection to end
    await bot?.stop();
    this.stopProgressBroadcast(id);
    this.bots.delete(id);
    await this.prisma.musicBot.delete({ where: { id } });
  }

  /** Stop and delete every music bot across every server - see clusterzx/ts6-manager#58. */
  async removeAllBots(): Promise<number> {
    const all = await this.prisma.musicBot.findMany({ select: { id: true } });
    for (const { id } of all) {
      await this.removeBot(id);
    }
    return all.length;
  }

  async getBotsForServer(configId: number): Promise<Array<{ botId: number; bot: VoiceBot }>> {
    const dbBots = await this.prisma.musicBot.findMany({
      where: { serverConfigId: configId },
      select: { id: true },
    });
    const result: Array<{ botId: number; bot: VoiceBot }> = [];
    for (const db of dbBots) {
      const bot = this.bots.get(db.id);
      if (bot && bot.status !== 'stopped') {
        result.push({ botId: db.id, bot });
      }
    }
    return result;
  }

  listBots(): Array<{ id: number; status: VoiceBotStatus; connection: BotConnectionInfo | null; nowPlaying: QueueItem | null }> {
    const list: Array<{ id: number; status: VoiceBotStatus; connection: BotConnectionInfo | null; nowPlaying: QueueItem | null }> = [];
    for (const [id, bot] of this.bots) {
      list.push({ id, status: bot.status, connection: this.getConnectionInfo(id), nowPlaying: bot.nowPlaying });
    }
    return list;
  }

  /** What a bot that is not connected is doing about it, for the UI: an
   * attempt running, waiting for the next automatic attempt (and when), or
   * done trying (and why). null when connected, or stopped on purpose. */
  getConnectionInfo(botId: number): BotConnectionInfo | null {
    const bot = this.bots.get(botId);
    if (!bot || bot.manuallyStopped) return null;
    if (bot.status === 'connected' || bot.status === 'playing' || bot.status === 'paused') return null;

    const state = this.reconnectState.get(botId);
    const kind = bot.failureKind ?? 'other';
    const reason = bot.failureReason;
    const attempt = state?.attempts ?? 0;
    const endless = bot.currentConfig.keepReconnecting ?? false;
    const base = { attempt, maxAttempts: MAX_RECONNECT_ATTEMPTS, endless, nextAttemptAt: null, kind, reason };

    if (this.gaveUp.has(botId)) return { ...base, phase: 'failed', attempt: MAX_RECONNECT_ATTEMPTS };

    // Refused for good (banned, wrong password, ...): nothing will be tried again
    if (this.refusedForGood(bot)) return { ...base, phase: 'failed' };
    if (state?.timer && state.nextAttemptAt !== null) {
      return { ...base, phase: 'retrying', nextAttemptAt: new Date(state.nextAttemptAt).toISOString() };
    }
    // An automatic attempt is under way (its grace pause included), or Start / boot is connecting.
    // 'error' is the half second between a failed attempt and the disconnect that
    // decides what happens next (retry or give up) - still "connecting", not "nothing".
    if (state || bot.status === 'starting' || bot.status === 'error') {
      return { ...base, phase: 'connecting' };
    }
    return null;
  }

  /** The server refused the bot and waiting does not help - or this bot is not meant to wait. */
  private refusedForGood(bot: VoiceBot): boolean {
    return bot.hasFatalError && !(bot.currentConfig.keepReconnecting && PASSING_REFUSALS.includes(bot.failureKind));
  }

  /** The setting was saved: it also counts for a bot that has given up already, or is in its endless attempts. */
  setKeepReconnecting(id: number, keepReconnecting: boolean): void {
    const bot = this.bots.get(id);
    if (!bot) return;
    bot.updateConfig({ keepReconnecting });
    if (keepReconnecting) {
      const gaveUp = this.gaveUp.delete(id);
      if ((gaveUp || bot.hasFatalError) && !bot.manuallyStopped) this.scheduleReconnect(id);
      return;
    }
    const state = this.reconnectState.get(id);
    if (!state?.timer || (!bot.hasFatalError && state.attempts <= MAX_RECONNECT_ATTEMPTS)) return;
    this.clearReconnect(id);
    if (!bot.hasFatalError) this.gaveUp.add(id);
  }

  async startBot(id: number): Promise<void> {
    const bot = this.bots.get(id);
    if (!bot && this.unreadableIdentity.has(id)) throw new AppError(409, `This bot's TeamSpeak identity ${UNDECRYPTABLE_HINT}. Start the backend with the key it was stored with.`);
    if (!bot) throw new AppError(404, `Music bot ${id} not found`);
    // Before the reset below, which would end the count of the automatic attempt that is connecting
    if (bot.isStarting) throw botAlreadyStarting();
    this.clearReconnect(id);
    await bot.start();
  }

  async restartBot(id: number): Promise<void> {
    const bot = this.bots.get(id);
    if (!bot) throw new AppError(404, `Music bot ${id} not found`);
    this.clearReconnect(id);
    bot.dropAutoplaySong();
    await bot.restart();
  }

  /** `rejoin`: it is started again at once, by a flow that goes on with it, so its autoplay song does not start over. */
  async stopBot(id: number, { rejoin = false } = {}): Promise<void> {
    const bot = this.bots.get(id);
    if (!bot) throw new AppError(404, `Music bot ${id} not found`);
    this.clearReconnect(id);
    if (!rejoin) bot.dropAutoplaySong();
    await bot.stop();
  }

  async stopAll(): Promise<void> {
    // Clear all reconnect timers first to prevent reconnect during shutdown
    for (const [id, state] of this.reconnectState) {
      if (state.timer) clearTimeout(state.timer);
    }
    this.reconnectState.clear();

    const promises: Promise<void>[] = [];
    for (const bot of this.bots.values()) {
      if (bot.status !== 'stopped') {
        // Waited for, or the process ends before the goodbye is sent and the server keeps the sessions until they time out
        promises.push(bot.stop().then(() => bot.whenClosed()));
      }
    }
    this.progressTimers.forEach((timer) => clearInterval(timer));
    this.progressTimers.clear();
    await Promise.allSettled(promises);
  }

  // --- Auto-reconnect logic ---

  private scheduleReconnect(botId: number): void {
    const bot = this.bots.get(botId);
    if (!bot) return;

    // Also covers the failure path of attemptReconnect: a refused connection
    // (banned, wrong password, ...) must not queue another attempt.
    if (this.refusedForGood(bot)) {
      this.clearReconnect(botId);
      return;
    }

    // Final: the disconnect event that follows the last failed attempt (and the
    // catch of attemptReconnect) must not start a new round
    if (this.gaveUp.has(botId)) return;

    let state = this.reconnectState.get(botId);
    if (!state) {
      state = { attempts: 0, timer: null, nextAttemptAt: null, running: false };
      this.reconnectState.set(botId, state);
    }

    // Prevent double-scheduling (can happen when both 'disconnected' handler
    // and attemptReconnect catch block trigger simultaneously)
    if (state.timer || state.running) return;

    const quickOnesUsed = state.attempts >= MAX_RECONNECT_ATTEMPTS;
    if (quickOnesUsed && !bot.currentConfig.keepReconnecting) {
      console.error(`[VoiceBotManager] Bot ${botId}: max reconnect attempts (${MAX_RECONNECT_ATTEMPTS}) reached, giving up`);
      this.gaveUp.add(botId);
      this.reconnectState.delete(botId);
      this.broadcastForBot(botId, 'music:bot:reconnectFailed', { botId });
      return;
    }

    const flood = bot.isFloodBlocked;
    let delay: number;
    if (flood) {
      delay = Math.min(Math.pow(2, state.attempts) * FLOOD_RECONNECT_BASE_MS, FLOOD_RECONNECT_MAX_MS);
      const { serverHost, serverPort } = bot.currentConfig;
      const server = `${serverHost}:${serverPort}`;
      const turn = Math.max(Date.now() + delay, this.floodNextSlot.get(server) ?? 0);
      this.floodNextSlot.set(server, turn + FLOOD_ATTEMPT_SPACING_MS);
      delay = turn - Date.now();
    } else if (quickOnesUsed || bot.hasFatalError) {
      delay = KEEP_RECONNECT_DELAY_MS;
    } else {
      delay = Math.min(Math.pow(2, state.attempts) * 1000, MAX_RECONNECT_DELAY_MS);
    }
    state.attempts++;
    console.log(`[VoiceBotManager] Bot ${botId}: reconnect attempt ${state.attempts}${bot.currentConfig.keepReconnecting ? '' : `/${MAX_RECONNECT_ATTEMPTS}`} in ${Math.round(delay / 100) / 10}s${flood ? ' (the server\'s flood protection refused the connection, backing off slowly)' : ''}`);

    state.nextAttemptAt = Date.now() + delay;
    state.timer = setTimeout(() => this.attemptReconnect(botId), delay);
  }

  private async attemptReconnect(botId: number): Promise<void> {
    const bot = this.bots.get(botId);
    const state = this.reconnectState.get(botId);
    if (!bot || !state) return;

    // Don't reconnect if bot hit a fatal error (wrong password, banned, etc.)
    if (bot.status === 'error') {
      console.log(`[VoiceBotManager] Bot ${botId}: in error state, aborting reconnect`);
      this.reconnectState.delete(botId);
      return;
    }

    // Start was pressed meanwhile: that attempt takes over
    if (bot.status !== 'stopped') {
      this.reconnectState.delete(botId);
      return;
    }

    state.timer = null;
    state.nextAttemptAt = null;
    state.running = true;

    try {
      // Ensure previous connection is fully cleaned up before reconnecting
      // This prevents duplicate clients when the TS server restarts
      bot.ensureDisconnected();
      await new Promise((r) => setTimeout(r, RECONNECT_GRACE_PERIOD_MS));
      // Stopped, started by hand or removed during the pause: this chain is over
      if (this.reconnectState.get(botId) !== state) return;

      await bot.start();
      console.log(`[VoiceBotManager] Bot ${botId}: reconnected successfully after ${state.attempts} attempt(s)`);
    } catch (err: any) {
      // Stopped by hand, or refused for good: already dealt with
      if (this.reconnectState.get(botId) !== state) return;
      state.running = false;
      console.error(`[VoiceBotManager] Bot ${botId}: reconnect attempt ${state.attempts} failed: ${err.message}`);
      // Schedule next attempt (guard in scheduleReconnect prevents double-scheduling
      // if 'disconnected' event also fires from the failed connect)
      this.scheduleReconnect(botId);
    }
  }

  /** Right after the bot connected: goes on with what the lost connection cut off, else starts the
   * configured autoplay track/station - never over a queue that survived on the same bot instance. */
  private async runAutoplayOnConnect(botId: number, bot: VoiceBot): Promise<void> {
    if (await bot.continueCutOff()) return;
    if (bot.queue.length > 0) return;

    const dbBot = await this.prisma.musicBot.findUnique({ where: { id: botId } });
    if (!dbBot || dbBot.autoplayMode === 'none') return;
    const blocklist = await loadBlocklist(this.prisma, dbBot.serverConfigId);

    if (dbBot.autoplayMode === 'song' && dbBot.autoplaySongId) {
      // Only the bot's own server's media (what the autoplay picker offers), whatever id was stored
      const song = await this.prisma.song.findFirst({ where: { id: dbBot.autoplaySongId, serverConfigId: dbBot.serverConfigId } });
      if (!song) return;
      blocklist.check(songFacts(song));
      const queueItem: QueueItem = {
        id: String(song.id),
        title: song.title,
        artist: song.artist ?? undefined,
        duration: song.duration ?? undefined,
        filePath: song.filePath,
        source: song.source as any,
        sourceUrl: song.sourceUrl ?? undefined,
        autoplay: true,
      };
      if (bot.status !== 'connected') return; // somebody started something during the lookups
      bot.queue.insertNext(queueItem);
      await bot.play(queueItem);
    } else if (dbBot.autoplayMode === 'radio' && dbBot.autoplayRadioStationId) {
      const station = await this.prisma.radioStation.findFirst({ where: { id: dbBot.autoplayRadioStationId, serverConfigId: dbBot.serverConfigId } });
      if (!station) return;
      blocklist.check(stationFacts(station));
      const queueItem: QueueItem = {
        id: `radio_${station.id}`,
        title: station.name,
        artist: station.genre ?? 'Radio',
        filePath: '',
        source: 'radio',
        streamUrl: station.url,
      };
      if (bot.status !== 'connected') return;
      await bot.playStream(queueItem);
    }
  }

  /**
   * Ends a video stream that nobody has watched for the time set in Settings ->
   * Streaming (0 = never). Called whenever something that bears on it changes -
   * the stream starts or stops, a viewer joins or leaves, the setting is saved -
   * and works out what is due from the bot's own state, so no caller has to know
   * whether the stream is empty right now.
   *
   * The setting is read on every evaluation rather than once when the stream
   * starts: lowering it applies to a stream that has already been empty a while.
   */
  private evaluateVideoIdleStop(botId: number): void {
    this.runVideoIdleStop(botId).catch((err: any) => {
      console.error(`[VoiceBotManager] Bot ${botId}: checking the idle video stream failed: ${err.message}`);
    });
  }

  /** Re-checks every running video stream; for when the setting was just saved. */
  reevaluateVideoIdleStops(): void {
    for (const [id, bot] of this.bots) {
      if (bot.videoStreaming) this.evaluateVideoIdleStop(id);
    }
  }

  private clearVideoIdleTimer(botId: number): void {
    const timer = this.videoIdleTimers.get(botId);
    if (timer) {
      clearTimeout(timer);
      this.videoIdleTimers.delete(botId);
    }
  }

  private async runVideoIdleStop(botId: number): Promise<void> {
    this.clearVideoIdleTimer(botId);
    const bot = this.bots.get(botId);
    if (!bot || !bot.videoStreaming || bot.videoViewerCount > 0) {
      this.videoEmptySince.delete(botId);
      return;
    }
    if (!this.videoEmptySince.has(botId)) this.videoEmptySince.set(botId, Date.now());

    const { idleStopMinutes } = await getStreamDefaults(this.prisma, bot.currentConfig.serverConfigId);

    // Whatever happened while the setting was being read ran its own evaluation
    // and has cleaned up after itself; this one must not set a timer for a
    // stream that has since gained a viewer or ended.
    if (!bot.videoStreaming || bot.videoViewerCount > 0) return;
    if (idleStopMinutes <= 0) return;

    const since = this.videoEmptySince.get(botId) ?? Date.now();
    const remaining = since + idleStopMinutes * 60_000 - Date.now();
    if (remaining > 0) {
      this.clearVideoIdleTimer(botId);
      this.videoIdleTimers.set(botId, setTimeout(() => this.evaluateVideoIdleStop(botId), remaining));
      return;
    }

    console.log(`[VoiceBotManager] Bot ${botId}: nobody has watched the video stream for ${idleStopMinutes} min, stopping it`);
    this.videoEmptySince.delete(botId);
    await bot.stopVideoStream();
  }

  private clearReconnect(botId: number): void {
    this.gaveUp.delete(botId);
    const state = this.reconnectState.get(botId);
    if (state?.timer) {
      clearTimeout(state.timer);
    }
    this.reconnectState.delete(botId);
  }

  private startProgressBroadcast(botId: number): void {
    this.stopProgressBroadcast(botId);
    const timer = setInterval(() => {
      const bot = this.bots.get(botId);
      if (!bot || bot.status !== 'playing') {
        this.stopProgressBroadcast(botId);
        return;
      }
      const progress = bot.playbackProgress;
      if (progress) {
        this.broadcastForBot(botId, 'music:bot:progress', {
          botId,
          position: progress.position,
          duration: progress.duration,
        });
      }
    }, PROGRESS_INTERVAL_MS);
    this.progressTimers.set(botId, timer);
  }

  private stopProgressBroadcast(botId: number): void {
    const timer = this.progressTimers.get(botId);
    if (timer) {
      clearInterval(timer);
      this.progressTimers.delete(botId);
    }
  }

  /**
   * An event of a bot that is only known by its id: it goes to the users who may see that bot - admins,
   * and the music roles granted its server connection. A bot that is gone is nobody's but the admins'.
   */
  private broadcastForBot(botId: number, type: string, payload: object): void {
    const cfg = this.bots.get(botId)?.currentConfig;
    sendToAudience(this.wss, type, payload, musicAudience(cfg?.serverConfigId, cfg?.serverPort));
  }
}
