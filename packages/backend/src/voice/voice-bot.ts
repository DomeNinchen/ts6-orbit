import { EventEmitter } from 'events';
import { existsSync } from 'fs';
import { Ts3Client, type Ts3ClientOptions, generateIdentity, type IdentityData, buildCommand, uploadAvatar, deleteAvatar } from './tslib/index.js';
import { DEFAULT_CHANNEL_MOVE_RC } from './tslib/client.js';
import { renderDescriptionTemplate, renderIdleDescriptionTemplate } from './description-template.js';
import { AudioPipeline, FRAME_MS, BYTES_PER_FRAME } from './audio/pipeline.js';
import { PlayQueue, type QueueItem } from './playlist/queue.js';
import { fetchIcyMetadata } from './audio/icy-metadata.js';
import { getAudioDuration } from './audio/music-library-scan.js';
import { StreamSignaling, logStreamSignaling, describeAnswerResult, sidecarRefusalReason, type ActiveStream, type SignalingMessage } from './streaming/stream-signaling.js';
import { SidecarClient } from './streaming/sidecar-client.js';
import { sharedSidecarProcess, stopSharedSidecarProcess, type SidecarProcess } from './streaming/sidecar-process.js';
import { STREAM_PRESETS, DEFAULT_PRESET, type VideoViewerInfo, type VideoStreamStatus, type VideoQueueItem } from './streaming/types.js';
import { downloadVideoForStream, safeUnlinkStreamTemp } from './streaming/video-download.js';
import { isDebugEnabled } from '../utils/debug-flags.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import type { BotDeniedAction, BotFailureKind, ClientPlatform } from '@ts6/common';
import { ChannelOccupancy } from './channel-occupancy.js';
import { DEFAULT_MAX_VIDEO_MINUTES } from '../utils/stream-defaults.js';
import { AppError } from '../middleware/error-handler.js';
import { resolveLive, liveVideoFormat, resolveLiveAudio, liveRetryDelayMs, LIVE_MAX_RETRIES, LIVE_STABLE_MS, LIVE_STALL_MS, LIVE_REBUFFER_MS, LIVE_REBUFFER_BYTES, LIVE_AD_HOLD_MS, twitchAdRunning, fetchLiveInfo, LIVE_INFO_REFRESH_MS } from './audio/live-source.js';

export const botNotConnected = () => new AppError(400, 'Bot is not connected', undefined, 'BOT_NOT_CONNECTED');
const noVideoStream = () => new AppError(409, 'No active video stream', undefined, 'NO_VIDEO_STREAM');

/** The bots with a video stream, oldest first, each from its start request until everything is torn down. */
const videoStreamers = new Set<VoiceBot>();

/** How many video streams may run at once: in the whole manager, and on one server connection (0 = no limit of its own). */
export interface VideoStreamLimits { total: number; perServer: number }

/** As many streams run as are allowed. Their bots are named only to those who may know them: `bots` and `naming` let a caller decide. */
export class VideoStreamLimitError extends AppError {
  constructor(private readonly max: number, private readonly onServer: boolean, readonly bots: readonly VoiceBotConfig[], known: (bot: VoiceBotConfig) => boolean) {
    const named = bots.filter(known);
    const hidden = bots.length - named.length;
    // The message reaches the TeamSpeak chat, where the nickname is what people see; `details` the web interface
    const running = [...named.map((b) => `"${b.nickname}"`), ...(hidden ? [hidden === 1 ? 'a music bot on another virtual server' : `${hidden} music bots on other virtual servers`] : [])].join(', ');
    super(409, `Only ${max} video stream${max === 1 ? '' : 's'} can run at a time ${onServer ? 'on this server connection' : 'in this manager'}, already streaming: ${running}`,
      named.map((b) => b.name).join(', ') || undefined, onServer ? 'VIDEO_STREAM_SERVER_LIMIT' : 'VIDEO_STREAM_LIMIT', { max, hidden });
  }
  naming(known: (bot: VoiceBotConfig) => boolean): VideoStreamLimitError { return new VideoStreamLimitError(this.max, this.onServer, this.bots, known); }
}

/** How often a bot checks that the sidecar its stream runs in is still the same one, and how many failed checks end the stream. */
const SIDECAR_CHECK_MS = 5000;
const SIDECAR_MISSES = 6;

/** How often a bot checks whether it has been alone long enough to pause. */
const IDLE_CHECK_INTERVAL_MS = 5000;
/**
 * Playback that stays stopped this long is no longer "the same playback": the
 * time spent alone then starts over with whatever plays next, instead of an
 * admin pressing Play in an empty channel after an hour being paused again
 * within seconds. Shorter gaps are just one track ending and the next beginning.
 */
const IDLE_PLAYBACK_GAP_MS = 30_000;

/**
 * How far behind its clock the playback loop may fall (after the event loop
 * stalled) and still catch up by sending the late frames back to back. A
 * longer stall drops the backlog of send slots - never audio - and continues.
 */
const MAX_CATCHUP_MS = 200;
/** How long the queue waits before it goes on behind a title that could not be started. */
const GO_ON_MS = 1000;

/** How much decoded song audio a bot buffers ahead of playback (5 s of 48 kHz stereo PCM). */
const SONG_BUFFER_BYTES = 5 * 48000 * 2 * 2;

export type VoiceBotStatus = 'stopped' | 'starting' | 'connected' | 'playing' | 'paused' | 'error';

/** Why a live stream ended for good: the web interface translates the code, the chat gets the English reason. */
export type LiveEndCode = 'offline' | 'time_limit' | 'unreachable';
export interface LiveEnd { title: string; code: LiveEndCode; at: number }

export interface PlaybackProgress {
  position: number;  // seconds
  duration: number;  // seconds
}

export interface VoiceBotConfig {
  id: number;
  serverConfigId: number;
  name: string;
  serverHost: string;
  serverPort: number;
  nickname: string;
  serverPassword?: string;
  defaultChannel?: string;
  channelPassword?: string;
  volume: number; // 0-100
  identity?: IdentityData;
  sidecarBinaryPath?: string;
  sidecarPort?: number;
  descriptionTemplate?: string;
  avatarImage?: { data: Buffer; mimeType: string };
  // client_description is documented (clientedit.txt in the official TS6
  // ServerQuery docs) as a `clientedit` parameter - i.e. set from outside via
  // ServerQuery, not via `clientupdate` on the bot's own voice connection,
  // which the TS6 server rejects outright (error 1538 "invalid parameter").
  // Confirmed against a real server: clientedit succeeds and the value reads
  // back correctly. Used for description pushes when present.
  //
  // A lookup, not a copy of the credentials: it hands out whatever WebQuery
  // client the connection pool currently holds for this bot's server (or null
  // when there is none), so an edited API key, host or port reaches a running
  // bot without a restart, and the bot does not open a query connection of its own.
  getWebQuery?: () => WebQueryClient | null;
  /** The virtual server this bot's voice port belongs to, for its WebQuery calls; undefined when it cannot be told. */
  getVirtualServerId?: () => Promise<number | undefined>;
  /** Operating system reported to the server on connect; Linux when unset. */
  clientPlatform?: ClientPlatform;
  /**
   * Minutes the bot keeps playing while no real user is in its channel before it
   * pauses itself (and carries on when somebody comes back); 0 or unset = never.
   */
  idlePauseMinutes?: number;
  /**
   * Client IDs of the app's other bots on the same server: they are voice
   * clients like any person and must not count as company for this one.
   */
  getOtherBotClientIds?: () => ReadonlySet<number>;
  /** Longest video (minutes) a stream may download; read from Settings -> Streaming at each download. */
  getMaxVideoMinutes?: () => Promise<number>;
  /** How many video streams may run at once, from Settings -> Streaming; one if unset. */
  getVideoStreamLimits?: () => Promise<VideoStreamLimits>;
  /** Live-stream rules from Settings -> Streaming, read at each live start. */
  getLiveSettings?: () => Promise<{ liveAudioEnabled: boolean; liveVideoEnabled: boolean; liveMaxMinutes: number }>;
  /** After the ten automatic attempts, go on every five minutes instead of giving up (see VoiceBotManager.scheduleReconnect). */
  keepReconnecting?: boolean;
  /** Loudness normalization: every song and radio station plays at about loudnessTargetLufs. Off = unchanged signal. */
  normalizeLoudness?: boolean;
  loudnessTargetLufs?: number;
  /** The ffmpeg filter for a track (null = play it unchanged); a file is measured first if it never was. */
  getLoudnessFilter?: (item: QueueItem, targetLufs: number) => Promise<string | null>;
}

/** How often a live video stream asks the sidecar whether its source is still delivering. */
const VIDEO_LIVE_CHECK_MS = 5000;

interface VideoLiveWatch {
  page: string;
  /** The media address(es) ffmpeg plays now; replaced on every re-resolve. */
  mediaUrl: string;
  audioUrl?: string;
  /** Set while a Twitch ad break holds the picture back. */
  adSince?: number;
  /** The playlist read as an ad for longer than LIVE_AD_HOLD_MS: play it as it is from then on. */
  ignoreAds?: boolean;
  title: string;
  retries: number;
  restartedAt: number;
  endsAt?: number;
  lastPackets: number;
  lastChangeAt: number;
  busy: boolean;
  lastError?: Error;
  /** When title and preview picture were last looked up (0 = not yet). */
  infoAt: number;
  thumbnail?: string;
}

// return_codes the bot sends with its own commands, so a refusal can name what was refused
const RC_PRIVATE_MESSAGE = 'pm';
const RC_CHANNEL_MESSAGE = 'channelmsg';
const DENIED_ACTIONS: Record<string, BotDeniedAction['action']> = {
  [RC_PRIVATE_MESSAGE]: 'privateMessage',
  [RC_CHANNEL_MESSAGE]: 'channelMessage',
  [DEFAULT_CHANNEL_MOVE_RC]: 'joinChannel',
};

/** permid -> permname per WebQuery client, filled on the first refusal that needs a name. */
const permissionNames = new WeakMap<WebQueryClient, Map<string, string>>();

/**
 * What the server's answer to clientinit means for the bot (codes measured on
 * TS6 beta15, #543): the kind the panel shows and whether retrying is
 * pointless. null for anything that is not a refused connection.
 */
export function classifyConnectRefusal(id: number, extraMsg?: string): { kind: BotFailureKind; fatal: boolean } | null {
  switch (id) {
    // 3329 is also the flood protection's answer to a burst of connections from one IP: no ban, it lifts by itself
    case 3329: return extraMsg && /flood/i.test(extraMsg) ? { kind: 'flood', fatal: false } : { kind: 'banned', fatal: true };
    case 1028: return { kind: 'password', fatal: true };
    case 1027: return { kind: 'serverFull', fatal: true };
    case 2568: return { kind: 'permission', fatal: true };
    // #552: the identity's security level is below the server's (extra_msg = level needed)
    case 519: return { kind: 'securityLevel', fatal: true };
    // #552: the unique ID is connected already (e.g. a person's own client with the imported identity)
    case 521: return { kind: 'clones', fatal: true };
    // #675: "invalid parameter size", measured to mean only the nickname (3 to 30 characters)
    case 1541: return { kind: 'nickname', fatal: true };
    default: return null;
  }
}

/** Start while an attempt is already connecting: a second one would only get in its way. */
export const botAlreadyStarting = () => new AppError(409, 'The bot is already connecting; wait for this attempt or press Stop');

const stoppedWhileStarting = () => new AppError(409, 'The bot was stopped before it was connected');

export class VoiceBot extends EventEmitter {
  private client: Ts3Client;
  private pipeline: AudioPipeline;
  readonly queue: PlayQueue;
  private config: VoiceBotConfig;
  private _status: VoiceBotStatus = 'stopped';
  private _lastError: string = '';
  private identity: IdentityData | null = null;
  private playbackTimer: ReturnType<typeof setTimeout> | null = null;
  private _nowPlaying: QueueItem | null = null;

  // Song playback state: a song is decoded while it plays (see startSong)
  private songDuration = 0;      // seconds, 0 if unknown
  private songOffset = 0;        // seconds into the song where the current decode started
  private songFramesSent = 0;    // frames sent since songOffset
  private songFilter: string | null = null; // loudness filter of the current song, kept for resume and seek
  private loopEpoch: number = 0;

  private lastVoiceSendAt = 0;       // performance.now() timestamp
  private lastVoiceLogAt = 0;        // rate limit logs

  private statWindowStart = 0;
  private statCount = 0;
  private statDtSum = 0;
  private statDtMin = Number.POSITIVE_INFINITY;
  private statDtMax = 0;

  // Who is in the bot's channel, and what the "pause when alone" rule has done
  private occupancy = new ChannelOccupancy();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  /** When the channel became empty of people (while the bot was playing); null while someone is there. */
  private _aloneSince: number | null = null;
  /** Since when playback has not been running while the channel is empty; see IDLE_PLAYBACK_GAP_MS. */
  private _notPlayingSince: number | null = null;
  /** The pause currently in force was made by the "alone" rule, not by a person: only that one is undone by it. */
  private _idlePaused = false;
  /** A radio stream that was paused: it has no position to keep, so resuming plays the station again. */
  private _pausedStream: QueueItem | null = null;
  /** A schedule switched to this station while requests were still queued: it starts once the queue has run out. */
  private pendingStation: QueueItem | null = null;
  /** The title the nickname and description name right now. */
  private shown: QueueItem | null = null;
  /** What a lost connection cut off, where (seconds), and whether it was the queue's current track; until something else is played. */
  private cutOff: { item: QueueItem; at: number; queued: boolean } | null = null;
  /** pause() is in force; the status alone does not tell once an error has replaced it. */
  private held = false;

  // Streaming state (radio)
  private _isStreaming: boolean = false;
  private streamKill: (() => void) | null = null;
  private streamChunks: Buffer[] = [];
  private streamChunksSize: number = 0;
  private streamStartTime: number = 0;

  // Nickname "now playing" state
  private _originalNickname: string;

  // ICY metadata polling (radio)
  private icyPollTimer: ReturnType<typeof setInterval> | null = null;
  private lastStreamTitle: string = '';

  // Description template refresh (keeps {remaining}/{elapsed} current while playing)
  private descriptionTimer: ReturnType<typeof setInterval> | null = null;
  /** The "no WebQuery, so no description" note is logged once per bot, not on every refresh. */
  private descriptionUnavailableLogged = false;

  // Reconnect: distinguishes manual stop from unexpected disconnect
  private _manuallyStopped: boolean = false;
  /** Counts the stop() calls, so that a start() waiting for a teardown notices a later one. */
  private stops = 0;
  // The server refused the connection for a reason retrying cannot fix
  // (banned, wrong server password, server full); cleared by the next start().
  private _fatalError: boolean = false;
  // The server's flood protection refused it (reported as "banned", but no ban
  // rule exists and it lifts by itself): worth retrying, only slowly. Cleared
  // by the next start().
  private _floodBlocked: boolean = false;
  // What the server said about refusing the current/last connection attempt
  // (null when it said nothing specific); cleared by the next start().
  private _failureKind: BotFailureKind | null = null;
  private _failureReason: string = '';
  private _deniedAction: BotDeniedAction | null = null;

  // Video streaming state
  private signaling: StreamSignaling | null = null;
  private sidecarProc: SidecarProcess | null = null;
  private sidecarHttp: SidecarClient | null = null;
  private _sidecarTimer: ReturnType<typeof setInterval> | null = null;
  private _videoStreaming: boolean = false;
  private _videoEnding: Promise<void> | null = null;
  private _activeStreamId: string | null = null;
  private _videoSource: string | null = null;
  private _videoQueue: VideoQueueItem[] = [];
  private _videoNowPlaying: VideoQueueItem | null = null;
  private _videoPreset: string = DEFAULT_PRESET;
  private _videoFramerate: number = STREAM_PRESETS[DEFAULT_PRESET]?.framerate ?? 30;
  private _videoBitrate: string = STREAM_PRESETS[DEFAULT_PRESET]?.bitrate ?? '2500k';
  // 100 is "leave the source alone"; the real value comes from the caller,
  // which reads it from the stream defaults in Settings.
  private _videoVolume: number = 100;
  private _videoStartedAt: number | null = null;
  private _videoTempFile: string | null = null;
  private _videoEndTimer: ReturnType<typeof setTimeout> | null = null;
  /** The live page now streaming as video; its media address is looked up again when the sidecar reports it broke off. */
  private _videoLive: VideoLiveWatch | null = null;
  /** How the last live stream (sound or video) ended, for the web interface to tell whoever has the bot open. */
  private _lastLiveEnd: LiveEnd | null = null;
  private _videoLiveTimer: ReturnType<typeof setInterval> | null = null;
  private _viewers: Map<number, VideoViewerInfo> = new Map();
  /** Viewers sent a reconnectOffer whose answer has not come back yet. */
  private _awaitingAnswer = new Set<number>();
  private signalingQueue: Promise<void> = Promise.resolve();

  constructor(config: VoiceBotConfig) {
    super();
    this.config = config;
    this._originalNickname = config.nickname;
    this.client = new Ts3Client();
    this.pipeline = new AudioPipeline();
    this.queue = new PlayQueue();

    // Queue length affects {queue_length} - refresh on change instead of
    // polling for it, same "event-driven, not prophylactic" reasoning as
    // descriptionNeedsTimer() below for the time-based placeholders.
    this.queue.on('lengthChange', () => this.refreshDescriptionNow());

    this.client.on('error', (err) => {
      // Why this connection attempt (or the running connection) failed:
      // the server's refusal with its own words, a timeout, an unresolvable
      // host... The first error of an attempt is the cause, later ones are
      // fallout. (_lastError can't serve: it also takes every harmless
      // command error of a running session.)
      if (!this._failureReason) this._failureReason = err.message;
      this._status = 'error';
      this.emit('error', err);
      this.emit('statusChange', this._status);
    });

    this.client.on('disconnected', () => {
      this.stopIdleWatch();
      this.occupancy.reset();
      this.stopIcyPolling();
      // A person's pause stays one. After a timeout, nobody heard what was sent since the server's last sign of life.
      const held = this.held && !this._idlePaused;
      const item = held ? null : this._nowPlaying;
      const cutOff = item ? { item, at: Math.max(0, this.songPosition - this.client.silentSeconds), queued: this.queue.current === item } : this.cutOff;
      this.stopPlayback();
      this.cutOff = cutOff;
      this.held = held;
      if (this.descriptionTimer) {
        clearInterval(this.descriptionTimer);
        this.descriptionTimer = null;
      }
      this._status = 'stopped';
      this._nowPlaying = null;
      if (this._videoStreaming) {
        // TeamSpeak ended the stream with the connection, so there is nobody left to send anything to
        this.signaling?.dispose();
        this.signaling = null;
        this.stopVideoStream().catch((err) => console.error(`[VoiceBot ${this.config.id}] Ending the video stream failed: ${err.message}`));
      }
      this.emit('statusChange', this._status);
      this.emit('disconnected');
    });

    this.client.on('ts3error', (params: Record<string, string>) => {
      const id = Number.parseInt(params.id || '0');
      if (id === 0) return; // success answer to a command sent with a return_code
      const msg = params.msg || 'unknown error';
      // extra_msg tells what "banned" means: 'flood prevention, please try
      // again later', or a real ban's reason and remaining time
      const extra = params.extra_msg;
      this._lastError = `TS3 error ${id}: ${msg}${extra ? ` (${extra.replace(/\s+/g, ' ')})` : ''}`;
      // Connected: the server refused one command; the connection stays (#543)
      if (this.client.getState() === 'connected') {
        if (id === 2568) this.recordDenied(params);
        return;
      }
      const refusal = classifyConnectRefusal(id, extra);
      if (!refusal) return;
      this._failureKind = refusal.kind;
      if (refusal.kind === 'permission') this.namePermissionInFailure(params.failed_permid);
      if (!refusal.fatal) {
        this._floodBlocked = true;
        return;
      }
      this._fatalError = true;
      this._status = 'error';
      this.emit('statusChange', this._status);
      this.emit('fatalError', this._lastError);
    });

    this.client.on('command', (cmd) => {
      // Who comes and goes in the channel; a change can decide the "alone" rule at once
      try {
        if (this.occupancy.handle(cmd, this.client.getClientId())) this.evaluateIdle();
      } catch (err: any) {
        console.error(`[VoiceBot ${this.config.id}] Reading the channel's occupants failed: ${err.message}`);
      }
      this.emit('command', cmd);
    });

    this.client.on('textMessage', (data: Record<string, string>) => {
      this.emit('textMessage', data);
    });
  }

  get id(): number {
    return this.config.id;
  }

  get status(): VoiceBotStatus {
    return this._status;
  }

  get nowPlaying(): QueueItem | null {
    return this._nowPlaying;
  }

  get lastLiveEnd(): LiveEnd | null {
    return this._lastLiveEnd;
  }

  get isStreaming(): boolean {
    return this._isStreaming;
  }

  /** An attempt is under way, and nobody has ended it yet. */
  get isStarting(): boolean {
    return this._status === 'starting' && !this.client.closing;
  }

  get manuallyStopped(): boolean {
    return this._manuallyStopped;
  }

  get hasFatalError(): boolean {
    return this._fatalError;
  }

  get isFloodBlocked(): boolean {
    return this._floodBlocked;
  }

  get failureKind(): BotFailureKind | null {
    return this._failureKind;
  }

  /** The last command the server refused this connection for a missing permission; null since (re)connecting. */
  get deniedAction(): BotDeniedAction | null {
    return this._deniedAction;
  }

  private recordDenied(params: Record<string, string>): void {
    const denied: BotDeniedAction = {
      action: DENIED_ACTIONS[params.return_code ?? ''] ?? 'other',
      permission: params.failed_permid ? `id ${params.failed_permid}` : 'unknown',
      at: new Date().toISOString(),
    };
    this._deniedAction = denied;
    void this.permissionName(params.failed_permid).then((name) => {
      if (name) denied.permission = name;
      console.warn(`[VoiceBot ${this.config.id}] The server refused ${denied.action} (2568, missing permission ${denied.permission}); the bot stays connected`);
    });
  }

  /** A connect refused with 2568: put the permission's name into the reason the panel shows. */
  private namePermissionInFailure(permid?: string): void {
    void this.permissionName(permid).then((name) => {
      if (name) this._failureReason = this._failureReason.replace(`permission id ${permid}`, name);
    });
  }

  /** Name of a permission id via WebQuery `permissionlist` (once per query client); null without WebQuery or on failure. */
  private async permissionName(permid?: string): Promise<string | null> {
    const webQuery = this.config.getWebQuery?.();
    if (!permid || !webQuery) return null;
    try {
      let names = permissionNames.get(webQuery);
      if (!names) {
        const list = await webQuery.execute(0, 'permissionlist');
        names = new Map((Array.isArray(list) ? list : [list]).map((p: any) => [String(p.permid), String(p.permname)]));
        permissionNames.set(webQuery, names);
      }
      return names.get(permid) ?? null;
    } catch (err: any) {
      console.warn(`[VoiceBot ${this.config.id}] Looking up permission id ${permid} failed: ${err.message}`);
      return null;
    }
  }

  /** The server's (or the network's) own words for why the last connection attempt failed; '' if none did. */
  get failureReason(): string {
    return this._failureReason;
  }

  get playbackProgress(): PlaybackProgress | null {
    if (!this._nowPlaying) return null;
    if (this._isStreaming) {
      return {
        position: (Date.now() - this.streamStartTime) / 1000,
        duration: 0, // Live stream — no known duration
      };
    }
    if (this._pausedStream) return null;
    return { position: this.songPosition, duration: this.songDuration };
  }

  private get songPosition(): number {
    return this.songOffset + (this.songFramesSent * FRAME_MS) / 1000;
  }

  get lastError(): string {
    return this._lastError;
  }

  get ts3ClientId(): number {
    return this.client.getClientId();
  }

  /** Chat message to the channel the bot sits in (a voice client's channel message always goes there). */
  sendChannelMessage(msg: string): void {
    this.client.sendCommand(buildCommand('sendtextmessage', { targetmode: 2, msg, return_code: RC_CHANNEL_MESSAGE }));
  }

  sendTextMessage(targetClid: number, msg: string): void {
    const cmd = buildCommand('sendtextmessage', {
      targetmode: 1,
      target: targetClid,
      msg,
      return_code: RC_PRIVATE_MESSAGE,
    });
    this.client.sendCommand(cmd);
  }

  /**
   * Server groups (comma-separated sgids, TeamSpeak's own `client_servergroups`
   * format) for the given voice-connection client ID, via WebQuery
   * `clientlist -groups`. Used for chat-command permission checks
   * (DomeNinchen/ts6-orbit#184) - returns null if this bot has no
   * WebQuery connection configured, since there's then no way to look this
   * up at all (the voice connection's own protocol has no equivalent query).
   */
  async getClientServerGroups(clid: number, uid?: string): Promise<string | null> {
    const webQuery = this.config.getWebQuery?.();
    if (!webQuery) return null;
    const list = await webQuery.execute(await this.virtualServerId(), 'clientlist', { '-groups': '', '-uid': '' });
    const clients = Array.isArray(list) ? list : [list];
    // The UID as well: the same clid can be somebody else on another virtual server
    const match = clients.find((c: any) => Number(c.clid) === clid && (!uid || c.client_unique_identifier === uid));
    return match?.client_servergroups ?? '';
  }

  private async virtualServerId(): Promise<number> {
    return (await this.config.getVirtualServerId?.()) ?? 1;
  }

  /**
   * Server group id -> name map for this bot's virtual server, via WebQuery
   * `servergrouplist`. Used only to show a readable role name in a
   * chat-command permission denial (DomeNinchen/ts6-orbit#184) - returns
   * null under the same condition as getClientServerGroups().
   */
  async getServerGroupNames(): Promise<Record<string, string> | null> {
    const webQuery = this.config.getWebQuery?.();
    if (!webQuery) return null;
    const list = await webQuery.execute(await this.virtualServerId(), 'servergrouplist');
    const groups = Array.isArray(list) ? list : [list];
    const map: Record<string, string> = {};
    for (const g of groups) map[String(g.sgid)] = String(g.name ?? g.sgid);
    return map;
  }

  get currentConfig(): VoiceBotConfig {
    return { ...this.config };
  }

  /** The unique ID the bot is connected with right now, which is a throwaway one when it has no stored identity. */
  get liveIdentityUid(): string | null {
    return this.identity?.uid ?? null;
  }

  updateConfig(partial: Partial<VoiceBotConfig>): void {
    Object.assign(this.config, partial);
    if (partial.nickname) this._originalNickname = partial.nickname;
    // A changed "alone" time applies to the bot as it is now, not from the next track on
    if (partial.idlePauseMinutes !== undefined) this.evaluateIdle();
  }

  /** Push a new avatar immediately if connected; otherwise it uploads on the next connect. */
  async uploadAvatarNow(data: Buffer, mimeType: string): Promise<void> {
    this.config.avatarImage = { data, mimeType };
    if (this._status === 'stopped') return;
    await uploadAvatar(this.client, this.config.serverHost, data);
  }

  /** Remove the avatar server-side immediately if connected. */
  removeAvatarNow(): void {
    this.config.avatarImage = undefined;
    if (this._status === 'stopped') return;
    deleteAvatar(this.client);
  }

  /** Update the TS3 nickname to show what's playing. Max 30 chars. */
  private updateNowPlayingNickname(title: string): void {
    if (this._status === 'stopped') return;
    const prefix = this._originalNickname;
    const sep = ' \u266A '; // ♪
    const maxLen = 30;
    let nick = prefix + sep + title;
    if (nick.length > maxLen) {
      const available = maxLen - prefix.length - sep.length - 1; // -1 for …
      nick = prefix + sep + (available > 0 ? title.substring(0, available) + '\u2026' : '\u2026');
    }
    try {
      this.client.sendCommand(buildCommand('clientupdate', { client_nickname: nick }));
    } catch { }
  }

  /** Reset TS3 nickname to original. */
  private resetNickname(): void {
    if (this._status === 'stopped') return;
    try {
      this.client.sendCommand(buildCommand('clientupdate', { client_nickname: this._originalNickname }));
    } catch { }
  }

  private pushDescription(rendered: string): void {
    const webQuery = this.config.getWebQuery?.();
    if (webQuery) {
      // clientedit (ServerQuery, edit-from-outside) instead of clientupdate
      // (self, over the voice connection) - see the comment on
      // VoiceBotConfig.getWebQuery for why.
      const clid = this.client.getClientId();
      this.virtualServerId().then((sid) => webQuery.execute(sid, 'clientedit', { clid, client_description: rendered }))
        .catch((err: any) => console.error(`[VoiceBot ${this.config.id}] clientedit client_description failed: ${err.message}`));
      return;
    }

    // No WebQuery client (the server connection has no API key, or is disabled):
    // there is no way to set the description. Over the voice connection itself
    // TS6 refuses it - measured on 6.0.0-beta13.1: `clientupdate client_description`
    // answers error 1538 "invalid parameter" while `clientupdate client_nickname`
    // is fine - so nothing is sent rather than a command that is rejected every time.
    if (rendered && !this.descriptionUnavailableLogged) {
      this.descriptionUnavailableLogged = true;
      console.log(`[VoiceBot ${this.config.id}] The description template is not shown: setting it needs a WebQuery connection, and this server connection has none`);
    }
  }

  /** Whether the configured template actually shows a time-based placeholder
   * - only then is periodic polling worth it; title/artist/queue_length are
   * already covered by the event-driven refreshes (song start, queue change,
   * settings change), so a template without a time placeholder needs no
   * timer at all. */
  private descriptionNeedsTimer(): boolean {
    return !!this.config.descriptionTemplate && /\{(remaining|remaining_min|elapsed|duration)\}/.test(this.config.descriptionTemplate);
  }

  /** Start or stop the 30s refresh timer to match whether one is currently
   * warranted (playing + template uses a time placeholder). */
  private syncDescriptionTimer(): void {
    const shouldRun = this._nowPlaying !== null && this.descriptionNeedsTimer();
    if (shouldRun && !this.descriptionTimer) {
      this.descriptionTimer = setInterval(() => this.updateDescription(), 30000);
    } else if (!shouldRun && this.descriptionTimer) {
      clearInterval(this.descriptionTimer);
      this.descriptionTimer = null;
    }
  }

  /** Render and push the configured description template while a track is
   * playing, and resync the refresh timer (started only if the template
   * actually needs one - see descriptionNeedsTimer). */
  private updateDescription(): void {
    if (this._status === 'stopped' || !this.config.descriptionTemplate || !this._nowPlaying) return;
    const progress = this.playbackProgress;
    const currentDuration = progress?.duration ?? 0;
    // Total time left is only meaningful if the current track's own duration
    // is known - a live stream (radio) has no defined end, so the "rest of
    // the queue" has no defined total either, however long it is.
    const currentRemaining = currentDuration > 0 ? Math.max(0, currentDuration - (progress?.position ?? 0)) : 0;
    const queueRemainingSeconds = currentDuration > 0
      ? currentRemaining + this.queueDurationFrom(this.queue.index + 1)
      : 0;
    this.pushDescription(renderDescriptionTemplate(this.config.descriptionTemplate, {
      title: this._nowPlaying.title,
      artist: this._nowPlaying.artist,
      position: progress?.position ?? 0,
      duration: currentDuration,
      queueRemaining: Math.max(0, this.queue.length - this.queue.index - 1),
      queueRemainingSeconds,
    }));
    this.syncDescriptionTimer();
  }

  /** Sum of known durations for queue items from `fromIndex` onward (an item
   * with no known duration - e.g. a local file scan never probed - counts as
   * 0 rather than making the whole total unknown). */
  private queueDurationFrom(fromIndex: number): number {
    return this.queue.getAll().slice(Math.max(0, fromIndex)).reduce((sum, item) => sum + (item.duration || 0), 0);
  }

  /** Stop the refresh timer and, if a template is configured, show it in its
   * idle form (title/artist "-", time fields "0") instead of going blank -
   * renders idle explicitly rather than relying on _nowPlaying already being
   * cleared, since call sites clear it at varying points relative to this. */
  private resetDescription(): void {
    if (this.descriptionTimer) {
      clearInterval(this.descriptionTimer);
      this.descriptionTimer = null;
    }
    if (this._status === 'stopped') return;
    if (!this.config.descriptionTemplate) {
      this.pushDescription('');
      return;
    }
    this.pushDescription(renderIdleDescriptionTemplate(this.config.descriptionTemplate, this.queue.length, this.queueDurationFrom(0)));
  }

  /** Push the description immediately with whatever template is currently
   * configured - e.g. right after the template was edited, instead of
   * waiting for the next song-start or the periodic refresh timer. Reflects
   * the currently playing track if there is one, otherwise the idle form. */
  refreshDescriptionNow(): void {
    if (this._status === 'stopped' || !this.config.descriptionTemplate) return;
    if (this._nowPlaying) {
      this.updateDescription(); // also resyncs the timer
    } else {
      this.pushDescription(renderIdleDescriptionTemplate(this.config.descriptionTemplate, this.queue.length, this.queueDurationFrom(0)));
      this.syncDescriptionTimer(); // stops a stale timer - shouldRun is false while idle
    }
  }

  /** Start polling ICY metadata for a radio stream. */
  private startIcyPolling(streamUrl: string): void {
    this.stopIcyPolling();
    this.lastStreamTitle = '';

    // Immediate first fetch
    void this.fetchAndUpdateIcy(streamUrl);

    this.icyPollTimer = setInterval(() => {
      void this.fetchAndUpdateIcy(streamUrl);
    }, 15000);
  }

  private async fetchAndUpdateIcy(streamUrl: string): Promise<void> {
    const station = this._nowPlaying;
    try {
      const title = await fetchIcyMetadata(streamUrl);
      // An answer that comes late must not name what plays by now
      if (!title || title === this.lastStreamTitle || !this._nowPlaying || this._nowPlaying !== station) return;
      this.lastStreamTitle = title;

      // Parse "Artist - Title" format
      const dashIdx = title.indexOf(' - ');
      if (dashIdx > 0) {
        this._nowPlaying.artist = title.substring(0, dashIdx).trim();
        this._nowPlaying.title = title.substring(dashIdx + 3).trim();
      } else {
        this._nowPlaying.title = title;
      }

      this.updateNowPlayingNickname(title);
      this.updateDescription();
      this.emit('metadataChange', this._nowPlaying);
    } catch { }
  }

  /** Live: title, channel and preview picture are looked up again every few minutes (shares the ICY timer slot). */
  private startLiveInfoPolling(item: QueueItem): void {
    this.stopIcyPolling();
    if (Date.now() - (item.liveInfoAt ?? 0) >= LIVE_INFO_REFRESH_MS) void this.refreshLiveInfo(item);
    this.icyPollTimer = setInterval(() => { void this.refreshLiveInfo(item); }, LIVE_INFO_REFRESH_MS);
  }

  private async refreshLiveInfo(item: QueueItem): Promise<void> {
    const info = await fetchLiveInfo(item.sourceUrl ?? item.streamUrl ?? '');
    if (!info || this._nowPlaying !== item) return;
    item.liveInfoAt = Date.now();
    if (info.thumbnail) item.thumbnail = info.thumbnail;
    if (info.title === item.title && info.artist === item.artist) return;
    item.title = info.title;
    item.artist = info.artist;
    this.updateNowPlayingNickname(item.title);
    this.updateDescription();
    this.emit('metadataChange', item);
  }

  private async refreshVideoLiveInfo(watch: VideoLiveWatch): Promise<void> {
    const info = await fetchLiveInfo(watch.page);
    if (!info || this._videoLive !== watch) return;
    watch.infoAt = Date.now();
    if (info.thumbnail) watch.thumbnail = info.thumbnail;
    watch.title = info.title;
    if (this._videoNowPlaying) this._videoNowPlaying.title = info.title;
  }

  /** The live preview picture's CDN address, for the backend to hand out; null when there is none. */
  liveThumbnailUrl(kind: 'audio' | 'video'): string | null {
    if (kind === 'video') return this._videoLive?.thumbnail || null;
    return this._nowPlaying?.source === 'live' ? this._nowPlaying.thumbnail || null : null;
  }

  private stopIcyPolling(): void {
    if (this.icyPollTimer) {
      clearInterval(this.icyPollTimer);
      this.icyPollTimer = null;
    }
    this.lastStreamTitle = '';
  }

  async start(): Promise<void> {
    // Stopped a moment ago (or an attempt just failed): that teardown ends first, or it would take the new connection with it
    const stops = this.stops;
    await this.client.whenClosed();
    if (stops !== this.stops) throw stoppedWhileStarting();
    if (this._status === 'starting') throw botAlreadyStarting();
    if (this._status === 'connected' || this._status === 'playing' || this._status === 'paused') {
      throw new AppError(409, 'Bot is already running');
    }

    this._manuallyStopped = false;
    this._fatalError = false;
    this._floodBlocked = false;
    this._failureKind = null;
    this._failureReason = '';
    this._deniedAction = null;
    this._status = 'starting';
    this.emit('statusChange', this._status);

    this.identity = this.config.identity ?? generateIdentity(8);

    const opts: Ts3ClientOptions = {
      host: this.config.serverHost,
      port: this.config.serverPort,
      identity: this.identity,
      nickname: this.config.nickname,
      serverPassword: this.config.serverPassword,
      defaultChannel: this.config.defaultChannel,
      channelPassword: this.config.channelPassword,
      platform: this.config.clientPlatform,
    };

    try {
      await this.client.connect(opts);
    } catch (err: any) {
      if (stops !== this.stops) throw stoppedWhileStarting();
      // A timeout or an unresolvable host rejects without any 'error' event
      if (!this._failureReason) this._failureReason = err.message;
      throw err;
    }
    this._status = 'connected';
    this.emit('statusChange', this._status);
    this.startIdleWatch();
    this.emit('connected');

    if (this.config.avatarImage) {
      uploadAvatar(this.client, this.config.serverHost, this.config.avatarImage.data)
        .catch((err) => console.error(`[VoiceBot ${this.config.id}] Avatar upload failed: ${err.message}`));
    }
    // Nothing is playing yet right after connecting - show the idle form of
    // the template (if any) instead of leaving the description blank/stale.
    this.refreshDescriptionNow();
  }

  async stop(): Promise<void> {
    this.stops++;
    this._manuallyStopped = true;
    this.pendingStation = null;
    this.stopIcyPolling();
    this.resetNickname();
    this.resetDescription();
    this.stopPlayback();
    this._nowPlaying = null;
    // Stop video stream if active
    if (this._videoStreaming) {
      await this.stopVideoStream();
    }
    this.client.disconnect();
  }

  /** Resolves once the connection a stop() ended is torn down. */
  whenClosed(): Promise<void> {
    return this.client.whenClosed();
  }

  /** Force-close the underlying socket if still open, without triggering reconnect */
  ensureDisconnected(): void {
    this.client.forceClose();
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async play(item: QueueItem, startSec = 0): Promise<void> {
    if (this._status !== 'connected' && this._status !== 'playing' && this._status !== 'paused') {
      throw botNotConnected();
    }

    this.stopIcyPolling();
    this.stopPlayback();
    const epoch = this.loopEpoch;
    this._nowPlaying = item;
    this._status = 'playing';
    this.emit('statusChange', this._status);
    this.emit('nowPlaying', item);

    try {
      // Decoding while playing gives no frame count up front: the length comes from the song's metadata
      const duration = item.duration && item.duration > 0
        ? item.duration
        : await getAudioDuration(item.filePath).catch(() => 0);
      if (epoch !== this.loopEpoch) return; // a newer play/stop took over while ffprobe ran
      const filter = await this.loudnessFilterFor(item);
      if (epoch !== this.loopEpoch) return; // ... or while the song was measured
      this.songFilter = filter;
      this.songDuration = duration;
      await this.startSong(item.filePath, startSec);
    } catch (err) {
      this.cannotPlay(item);
      throw err;
    }
  }

  /** A title that could not be started, or a station that broke off: nothing of it stays behind, and the queue goes on. */
  private cannotPlay(item: QueueItem): void {
    this.stopIcyPolling();
    this.stopPlayback();
    this.client.sendVoiceStop();
    this._nowPlaying = null;
    this._status = 'connected';
    this.emit('statusChange', this._status);
    this.goOnAfter(item);
  }

  /** Not at once: a row of such titles (a music folder that is gone) would start one ffmpeg right after the other. */
  private goOnAfter(item: QueueItem): void {
    if (this._status !== 'connected') return; // what played before still does
    const epoch = this.loopEpoch;
    const before = this.queue.current;
    this.cutOff = { item, at: 0, queued: true }; // for a connection lost meanwhile
    setTimeout(() => {
      if (epoch !== this.loopEpoch || this._status !== 'connected') return;
      const { current } = this.queue;
      if (!current || current === before) this.playNextInQueue(); // else somebody is starting another one
    }, GO_ON_MS);
  }

  /** Only once a title plays: TeamSpeak's default flood limit refuses a nickname change per second, which a row of broken titles would make. */
  private showOnServer(): void {
    const item = this._nowPlaying;
    if (!item || item === this.shown) return; // resumed, or another place in it
    this.shown = item;
    this.updateNowPlayingNickname(item.title);
    this.updateDescription();
    this.emit('started', item);
  }

  /** Goes on with what a lost connection cut off, a song where it was; false when there was nothing or nothing is left of it. True as well for a person's pause, which outlasts the connection: no autoplay then. */
  async continueCutOff(): Promise<boolean> {
    const cut = this.cutOff;
    this.cutOff = null;
    if (!cut) return this.held;
    if (cut.queued && this.queue.current !== cut.item) {
      // Taken out or another one chosen in the meantime
      const next = this.queue.current ?? this.queue.next();
      if (next) await this.playItem(next);
      return !!next;
    }
    // As a retry, a broadcast that is not reachable (any more) is tried again and then makes way for the queue
    if (cut.item.streamUrl) await this.playStream(cut.item, { continuing: true, liveRetry: cut.item.source === 'live' ? 1 : undefined });
    else await this.play(cut.item, cut.at);
    return true;
  }

  /** Stopped on purpose: the bot's own autoplay song is over and must not look like a queue that waits. */
  dropAutoplaySong(): void {
    if (this.queue.current?.autoplay) this.queue.removeAt(0);
  }

  /** Plays a queue entry the way its kind needs: radio and live entries stream, everything else is a file. */
  playItem(item: QueueItem): Promise<void> {
    return item.streamUrl ? this.playStream(item) : this.play(item);
  }

  /**
   * Radio station or live broadcast. A live entry (source 'live') carries its page
   * URL; the short-lived media address is looked up again on every start, retry and
   * resume. `continuing` = a retry or resume of the same session (keeps its time limit).
   */
  async playStream(item: QueueItem, opts: { liveRetry?: number; continuing?: boolean } = {}): Promise<void> {
    if (this._status !== 'connected' && this._status !== 'playing' && this._status !== 'paused') {
      throw botNotConnected();
    }
    if (!item.streamUrl) {
      throw new AppError(400, 'No streamUrl provided');
    }
    const isLive = item.source === 'live';
    if (isLive) {
      const live = await this.config.getLiveSettings?.();
      if (live && !live.liveAudioEnabled) {
        if (this._nowPlaying === item) this.cannotPlay(item); // paused, or a retry
        else this.goOnAfter(item);
        throw new AppError(400, 'Live streams are switched off - an admin can allow them for this server connection under Settings -> Streaming', undefined, 'LIVE_DISABLED');
      }
      if (!opts.continuing) item.liveEndsAt = live?.liveMaxMinutes ? Date.now() + live.liveMaxMinutes * 60_000 : undefined;
    }

    this.stopIcyPolling();
    this.stopPlayback();
    const before = this.loopEpoch;
    this._nowPlaying = item;
    this._isStreaming = true;
    this._status = 'playing';
    this.streamStartTime = Date.now();
    this.emit('statusChange', this._status);
    this.emit('nowPlaying', item);
    if (isLive) this.startLiveInfoPolling(item);
    else this.startIcyPolling(item.streamUrl);

    try {
      const source = isLive ? await resolveLiveAudio(item.sourceUrl ?? item.streamUrl) : item.streamUrl;
      if (before !== this.loopEpoch) return; // stopped or replaced while yt-dlp looked the stream up
      // Live streams are never normalized; a radio station only once its stored value exists
      const stream = await this.pipeline.toPcmStream(source, isLive ? null : await this.loudnessFilterFor(item));
      if (before !== this.loopEpoch) { stream.kill(); return; }
      this.streamKill = stream.kill;
      this.streamChunks = [];
      this.streamChunksSize = 0;
      this.showOnServer();

      const epoch = ++this.loopEpoch;
      let framesSent = 0;
      const startTime = performance.now();
      let lastDataAt = startTime;

      stream.stdout.on('data', (chunk: Buffer) => {
        if (epoch !== this.loopEpoch) return;
        lastDataAt = performance.now();
        this.streamChunks.push(chunk);
        this.streamChunksSize += chunk.length;
      });

      stream.process.on('close', () => {
        if (epoch !== this.loopEpoch) return;
        if (isLive) { this.liveDropped(item, opts.liveRetry ?? 0, performance.now() - startTime); return; }
        this.cannotPlay(item);
        this.emit('trackEnd', item);
      });

      stream.process.on('error', (err) => {
        if (epoch !== this.loopEpoch) return;
        this._isStreaming = false;
        this.streamKill = null;
        this._status = 'error';
        this.emit('error', err);
        this.emit('statusChange', this._status);
      });

      let nextDue = performance.now() + 200; // initial buffer delay
      let rebuffering = false;

      const tick = () => {
        if (epoch !== this.loopEpoch) return;

        const now = performance.now();

        // If we're early, wait until the next due time
        if (now < nextDue) {
          this.playbackTimer = setTimeout(tick, Math.max(1, nextDue - now));
          return;
        }

        // Behind after a stall: catch up on what ffmpeg already buffered (see startSong)
        if (now - nextDue > MAX_CATCHUP_MS) nextDue = now;

        if (isLive) {
          if (item.liveEndsAt && Date.now() >= item.liveEndsAt) {
            this.endLive(item, 'Live stream stopped: it reached the time limit for live streams', 'time_limit');
            return;
          }
          // A playlist that stopped growing leaves ffmpeg waiting forever: treat silence as a drop (close -> liveDropped)
          if (now - lastDataAt > LIVE_STALL_MS) { stream.kill(); lastDataAt = now; }
          // Source slower than real time (Twitch hiccup): one longer pause until LIVE_REBUFFER_MS
          // are buffered again, instead of a short gap every few seconds
          if (!rebuffering && this.streamChunksSize < BYTES_PER_FRAME) {
            rebuffering = true;
            this.client.sendVoiceStop();
            if (isDebugEnabled('voice')) console.log(`[VoiceBot] Live buffer ran dry, waiting for ${LIVE_REBUFFER_MS / 1000} s of sound`);
          } else if (rebuffering && this.streamChunksSize >= LIVE_REBUFFER_BYTES) {
            rebuffering = false;
          }
        }

        // Send exactly one frame if available
        const frame = rebuffering ? null : this.takeFromStreamChunks(BYTES_PER_FRAME);
        if (frame) {
          const opusFrame = this.pipeline.encodeFrame(frame, this.config.volume);
          this.sendVoiceFrame(opusFrame);
        }

        // Next slot
        nextDue += FRAME_MS;

        const delay = nextDue - performance.now();

        if (delay > 2) {
          this.playbackTimer = setTimeout(tick, delay);
        } else {
          setImmediate(tick);
        }
      };

      this.playbackTimer = setTimeout(tick, 200);
    } catch (err) {
      if (before !== this.loopEpoch) return; // something newer plays now; this attempt no longer matters
      if (opts.liveRetry) { this.liveDropped(item, opts.liveRetry, 0, err as Error); return; }
      this.cannotPlay(item);
      throw err;
    }
  }

  /**
   * The live stream broke off (ffmpeg ended, went silent, or a retry failed): look the
   * address up again after a short pause, up to LIVE_MAX_RETRIES times in a row, then give up.
   */
  private liveDropped(item: QueueItem, attempt: number, playedMs: number, lastError?: Error): void {
    const next = playedMs >= LIVE_STABLE_MS ? 1 : attempt + 1;
    if (next > LIVE_MAX_RETRIES) {
      // Only an AppError's message reaches the chat: those have no internal addresses in them (withoutAddresses), raw errors can
      const known = lastError instanceof AppError ? lastError : undefined;
      const offline = known?.code === 'LIVE_OFFLINE';
      this.endLive(item, offline
        ? 'Live stream ended: the channel went offline'
        : `Live stream ended: it broke off and could not be reached again${known ? ` (${known.message})` : ''}`, offline ? 'offline' : 'unreachable');
      return;
    }
    this.clearTimer(); // makes this run's callbacks stale; the retry starts a new one
    this.stopDecoder();
    this.client.sendVoiceStop();
    const epoch = this.loopEpoch;
    console.log(`[VoiceBot] Live stream "${item.title}" dropped, retry ${next}/${LIVE_MAX_RETRIES}${lastError ? `: ${lastError.message}` : ''}`);
    setTimeout(() => {
      if (epoch !== this.loopEpoch || this._nowPlaying !== item) return; // stopped, paused or replaced meanwhile
      this.playStream(item, { liveRetry: next, continuing: true }).catch((err) => this.endLive(item, `Live stream ended: ${err.message}`, 'unreachable'));
    }, liveRetryDelayMs(next));
  }

  /** Ends a live entry for good (offline, time limit) and moves on like the end of a song. */
  private endLive(item: QueueItem, reason: string, code: LiveEndCode): void {
    this._lastLiveEnd = { title: item.title, code, at: Date.now() };
    this.stopPlayback();
    this.client.sendVoiceStop();
    this._nowPlaying = null;
    this._status = 'connected';
    console.log(`[VoiceBot] ${reason}: "${item.title}"`);
    this.emit('statusChange', this._status);
    this.emit('liveEnded', item, reason);
    this.emit('trackEnd', item);
    this.playNextInQueue();
  }

  pause(): void {
    if (this._status !== 'playing') return;
    if (this._isStreaming && this._nowPlaying) {
      // A live stream has no position to come back to, and its ffmpeg would
      // keep filling the buffer while nothing plays it: stop it, remember what
      // it was, and play the station again on resume.
      this._pausedStream = this._nowPlaying;
      this.clearTimer();
      this.stopIcyPolling();
      this.stopDecoder();
      this._isStreaming = false;
    } else {
      // The song's position is kept, its decoder is not: resume() decodes on from there
      this.clearTimer();
      this.stopDecoder();
    }
    this.client.sendVoiceStop();
    this.held = true;
    this._status = 'paused';
    this.emit('statusChange', this._status);
  }

  resume(): void {
    if (this._status !== 'paused') return;
    this._idlePaused = false;
    if (this._pausedStream) {
      const station = this._pausedStream;
      this._pausedStream = null;
      this.playStream(station, { continuing: true }).catch((err) => this.emit('error', err));
      return;
    }
    const item = this._nowPlaying;
    if (!item) return;
    this.held = false;
    this._status = 'playing';
    this.emit('statusChange', this._status);
    this.startSong(item.filePath, this.songPosition).catch((err) => { this.cannotPlay(item); this.emit('error', err); });
  }

  seek(seconds: number): void {
    if (this._status !== 'playing' && this._status !== 'paused') return;
    const item = this._nowPlaying;
    if (!item || this._isStreaming || this._pausedStream) return;

    // Past the end decodes nothing, which ends the track like before
    const target = Math.max(0, this.songDuration > 0 ? Math.min(seconds, this.songDuration) : seconds);

    if (this._status === 'playing') {
      this.startSong(item.filePath, target).catch((err) => { this.cannotPlay(item); this.emit('error', err); });
    } else {
      this.songOffset = target;
      this.songFramesSent = 0;
    }
  }

  setVolume(volume: number): void {
    this.config.volume = Math.max(0, Math.min(100, volume));
    this.emit('volumeChange', this.config.volume);
  }

  skip(): void {
    // Setting "connected" below without a connection would end the automatic reconnect
    if (this.client.getState() !== 'connected') throw botNotConnected();
    this.stopIcyPolling();
    this.stopPlayback();
    this._nowPlaying = null;
    this._status = 'connected';
    this.emit('statusChange', this._status);

    this.playNextInQueue();
  }

  /** The current track is over: next one in the queue, else a station a schedule left waiting, else idle. */
  private playNextInQueue(): void {
    const next = this.queue.next();
    if (next) {
      this.playItem(next).catch((err) => this.emit('error', err));
    } else if (this.pendingStation) {
      const station = this.pendingStation;
      this.pendingStation = null;
      this.playStream(station).catch((err) => this.emit('error', err));
    } else {
      this.resetNickname();
      this.resetDescription();
    }
  }

  /**
   * Music schedule switch (flow action "Voice Play" in switch mode). The tracks of
   * the previous schedule entry leave the queue, requests stay. A track that is
   * playing ends first; a station never ends by itself, so it is replaced right away.
   * A station target waits behind the requests still queued.
   */
  switchSchedule(target: { tracks: QueueItem[] } | { station: QueueItem }): void {
    this.queue.removeScheduled();
    this.pendingStation = 'station' in target ? target.station : null;
    if ('tracks' in target) this.queue.addMany(target.tracks.map((t) => ({ ...t, scheduled: true })));
    if (this._status === 'playing' && this._nowPlaying?.source === 'radio') {
      this.skip();
    } else if (this._status === 'connected') {
      // An idle bot may hold a stopped track as current: that one is still to be heard
      const stopped = this.queue.current;
      if (stopped) this.playItem(stopped).catch((err) => this.emit('error', err));
      else this.playNextInQueue();
    }
  }

  previous(): void {
    if (this.client.getState() !== 'connected') throw botNotConnected();
    this.stopIcyPolling();
    this.stopPlayback();
    this._nowPlaying = null;
    this._status = 'connected';
    this.emit('statusChange', this._status);

    const prev = this.queue.previous();
    if (prev) {
      this.playItem(prev).catch((err) => this.emit('error', err));
    } else {
      this.resetNickname();
      this.resetDescription();
    }
  }

  stopAudio(): void {
    this.pendingStation = null;
    this.stopIcyPolling();
    this.stopPlayback();
    this.client.sendVoiceStop();
    this._nowPlaying = null;
    this.resetNickname();
    this.resetDescription();
    if (this._status === 'playing' || this._status === 'paused') {
      this._status = 'connected';
      this.emit('statusChange', this._status);
    }
  }

  private takeFromStreamChunks(n: number): Buffer | null {
    if (this.streamChunksSize < n) return null;

    const out = Buffer.allocUnsafe(n);
    let offset = 0;

    while (offset < n) {
      const head = this.streamChunks[0];
      const need = n - offset;

      if (head.length <= need) {
        head.copy(out, offset);
        offset += head.length;
        this.streamChunks.shift();
      } else {
        head.copy(out, offset, 0, need);
        this.streamChunks[0] = head.subarray(need);
        offset += need;
      }
    }

    this.streamChunksSize -= n;
    return out;
  }

  private sendVoiceFrame(opusFrame: Buffer): void {
    const now = performance.now();
    const dt = this.lastVoiceSendAt ? (now - this.lastVoiceSendAt) : 0;
    this.lastVoiceSendAt = now;

    const VOICE_DEBUG = isDebugEnabled('voice');

    if (VOICE_DEBUG) {
      // 1s stats
      if (!this.statWindowStart) this.statWindowStart = now;
      if (dt > 0) {
        this.statCount++;
        this.statDtSum += dt;
        this.statDtMin = Math.min(this.statDtMin, dt);
        this.statDtMax = Math.max(this.statDtMax, dt);
      }

      if (now - this.statWindowStart >= 1000) {
        const avg = this.statCount ? (this.statDtSum / this.statCount) : 0;
        console.log(
          `[voice] rate=${this.statCount}/s avg=${avg.toFixed(1)}ms min=${this.statDtMin.toFixed(1)} max=${this.statDtMax.toFixed(1)} streaming=${this._isStreaming}`
        );
        this.statWindowStart = now;
        this.statCount = 0;
        this.statDtSum = 0;
        this.statDtMin = Number.POSITIVE_INFINITY;
        this.statDtMax = 0;
      }
    }

    this.client.sendVoice(opusFrame);
  }

  /**
   * Plays the current song from `startSec` on, decoding it while it plays and
   * keeping only a few seconds buffered. Resolves once audio flows (or the song
   * turned out empty), rejects if ffmpeg fails before that. A later
   * play/seek/pause/stop supersedes it: its decoder is killed and it resolves.
   */
  private startSong(filePath: string, startSec: number): Promise<void> {
    this.clearTimer();
    this.stopDecoder();
    const epoch = this.loopEpoch;
    const stream = this.pipeline.fileToPcmStream(filePath, startSec, this.songFilter);
    this.streamKill = stream.kill;
    this.songOffset = startSec;
    this.songFramesSent = 0;
    let decodeDone = false;

    // "Audio clock": next frame is due at this timestamp
    let nextDue = 0;

    const tick = () => {
      if (epoch !== this.loopEpoch) return;

      const now = performance.now();

      // If we're early, wait until the next due time
      if (now < nextDue) {
        const delay = Math.max(1, nextDue - now);
        this.playbackTimer = setTimeout(tick, delay);
        return;
      }

      // Behind after an event-loop stall: the frames still due go out back to
      // back (the listener's jitter buffer absorbs that), the audio itself is
      // never skipped - a skipped frame is an audible click.
      if (now - nextDue > MAX_CATCHUP_MS) nextDue = now;

      // Send exactly ONE frame (if available); a song's last one is padded with silence
      let frame = this.takeFromStreamChunks(BYTES_PER_FRAME);
      if (!frame && decodeDone && this.streamChunksSize > 0) {
        frame = Buffer.alloc(BYTES_PER_FRAME);
        this.takeFromStreamChunks(this.streamChunksSize)!.copy(frame);
      }
      if (frame) {
        this.sendVoiceFrame(this.pipeline.encodeFrame(frame, this.config.volume));
        this.songFramesSent++;
        if (stream.stdout.isPaused() && this.streamChunksSize < SONG_BUFFER_BYTES / 2) stream.stdout.resume();
      }

      // End-of-track handling
      if (!frame && decodeDone) {
        this.client.sendVoiceStop();
        this.clearTimer();

        const finished = this._nowPlaying;
        this._nowPlaying = null;
        this._status = 'connected';
        this.emit('statusChange', this._status);
        this.emit('trackEnd', finished);

        // Track repeat
        if (this.queue.repeat === 'track' && finished) {
          this.play(finished).catch((err) => this.emit('error', err));
          return;
        }

        this.playNextInQueue();
        return;
      }

      // Schedule next tick for the next 20ms slot
      nextDue += FRAME_MS;

      const delay = nextDue - performance.now();

      if (delay > 2) {
        this.playbackTimer = setTimeout(tick, delay);
      } else {
        setImmediate(tick);
      }
    };

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) return reject(err);
        resolve();
        if (epoch !== this.loopEpoch) return;
        this.showOnServer();
        nextDue = performance.now();
        this.playbackTimer = setTimeout(tick, 0);
      };

      stream.stdout.on('data', (chunk: Buffer) => {
        if (epoch !== this.loopEpoch) return;
        this.streamChunks.push(chunk);
        this.streamChunksSize += chunk.length;
        // ffmpeg decodes far faster than real time; the pipe holds it back until the tick drains the buffer
        if (this.streamChunksSize >= SONG_BUFFER_BYTES) stream.stdout.pause();
        settle();
      });

      stream.process.on('close', (code) => {
        if (epoch !== this.loopEpoch) return settle(); // killed by whatever superseded it
        decodeDone = true;
        if (this.streamKill === stream.kill) this.streamKill = null;
        if (code === 0) return settle(); // a song without any audio ends right away
        if (settled) console.warn(`[VoiceBot ${this.config.id}] ffmpeg stopped with code ${code} while decoding ${filePath}`);
        settle(existsSync(filePath)
          ? new AppError(502, `FFmpeg could not decode the file (exit code ${code})`)
          : new AppError(404, 'The file of this song no longer exists on the server', undefined, 'SONG_FILE_GONE'));
      });

      stream.process.on('error', (err) => {
        settle(epoch === this.loopEpoch ? new AppError(502, `FFmpeg not found or failed to start: ${err.message}`) : undefined);
      });
    });
  }

  /** Kills the running ffmpeg (song or radio) and drops what it had buffered. */
  private stopDecoder(): void {
    if (this.streamKill) {
      this.streamKill();
      this.streamKill = null;
    }
    this.streamChunks = [];
    this.streamChunksSize = 0;
  }

  private clearTimer(): void {
    this.loopEpoch++;
    if (this.playbackTimer) {
      clearTimeout(this.playbackTimer);
      this.playbackTimer = null;
    }
  }

  private stopPlayback(): void {
    this.clearTimer();
    this.songDuration = 0;
    this.songOffset = 0;
    this.songFramesSent = 0;
    this.songFilter = null;
    // Whatever was paused is over now (a new track, Stop, a disconnect): there is nothing left to resume
    this._pausedStream = null;
    this.cutOff = null;
    this.shown = null;
    this.held = false;
    this._idlePaused = false;
    this.stopDecoder();
    this._isStreaming = false;
  }

  /** The loudness filter for a track, or null when normalization is off or the track has no usable measurement. */
  private async loudnessFilterFor(item: QueueItem): Promise<string | null> {
    if (!this.config.normalizeLoudness || !this.config.getLoudnessFilter) return null;
    try {
      return await this.config.getLoudnessFilter(item, this.config.loudnessTargetLufs ?? -16);
    } catch (err: any) {
      console.warn(`[VoiceBot ${this.config.id}] Loudness lookup failed, playing unchanged: ${err?.message ?? err}`);
      return null;
    }
  }

  // ─── Pause when alone ───────────────────────────────────────

  /** The current pause was made by the "alone" rule (and will be undone by it). */
  get idlePaused(): boolean {
    return this._idlePaused;
  }

  /** People (other than this bot and the app's other bots) in the bot's channel; null while that is not known. */
  get channelPeopleCount(): number | null {
    return this.occupancy.countPeople(this.client.getClientId(), this.config.getOtherBotClientIds?.());
  }

  /** Client IDs of the people counted by {@link channelPeopleCount}; null while that is not known. */
  get channelPeopleIds(): Set<number> | null {
    return this.occupancy.peopleIds(this.client.getClientId(), this.config.getOtherBotClientIds?.());
  }

  private startIdleWatch(): void {
    this.stopIdleWatch();
    // The occupants are only ever told to the bot, never asked for, so an event
    // is what ends being alone - but the time running out is no event, and
    // neither is a setting that changed: those are what this tick is for.
    this.idleTimer = setInterval(() => this.evaluateIdle(), IDLE_CHECK_INTERVAL_MS);
    this.idleTimer.unref?.();
  }

  private stopIdleWatch(): void {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    this._aloneSince = null;
    this._notPlayingSince = null;
  }

  /**
   * Never lets a failure here reach the audio path: this runs from the voice
   * connection's command handler and from a timer, so an exception would end up
   * in the middle of playback.
   */
  private evaluateIdle(): void {
    try {
      this.runIdleEvaluation();
    } catch (err: any) {
      console.error(`[VoiceBot ${this.config.id}] Checking whether the bot is alone failed: ${err.message}`);
    }
  }

  private runIdleEvaluation(): void {
    if (this._status !== 'playing' && this._status !== 'paused' && this._status !== 'connected') return;

    const minutes = this.config.idlePauseMinutes ?? 0;
    const people = this.channelPeopleCount;

    // The rule is off, or the bot does not know its channel yet: nothing to decide, and a
    // pause the rule made earlier is not left behind by a rule that no longer exists.
    if (minutes <= 0 || people === null) {
      this._aloneSince = null;
      this._notPlayingSince = null;
      if (minutes <= 0 && this._idlePaused) this.resumeFromIdle();
      return;
    }

    if (people > 0) {
      this._aloneSince = null;
      this._notPlayingSince = null;
      if (this._idlePaused) this.resumeFromIdle();
      return;
    }

    // Alone. The time counts while the bot is playing; a long stop in between starts it over.
    const now = Date.now();
    if (this._status === 'playing') {
      this._notPlayingSince = null;
      this._aloneSince ??= now;
      if (now - this._aloneSince >= minutes * 60_000) this.pauseForIdle(minutes);
    } else if (!this._idlePaused) {
      this._notPlayingSince ??= now;
      if (now - this._notPlayingSince >= IDLE_PLAYBACK_GAP_MS) this._aloneSince = null;
    }
  }

  private pauseForIdle(minutes: number): void {
    console.log(`[VoiceBot ${this.config.id}] Nobody has been in the channel for ${minutes} min, pausing`);
    // Set before pausing so whoever hears the status change already sees whose pause it is
    this._idlePaused = true;
    this.pause();
    if (this._status !== 'paused') this._idlePaused = false;
    this._aloneSince = null;
  }

  private resumeFromIdle(): void {
    console.log(`[VoiceBot ${this.config.id}] Someone is in the channel again, resuming`);
    this._idlePaused = false;
    this.resume();
  }

  // ─── Video Streaming ────────────────────────────────────────

  get videoStreaming(): boolean {
    return this._videoStreaming;
  }

  /**
   * TeamSpeak clients watching the video stream right now. The web UI's own
   * preview player is a peer of the sidecar but not listed here, so an admin
   * watching it does not count as a viewer.
   */
  get videoViewerCount(): number {
    return this._viewers.size;
  }

  get videoStreamStatus(): VideoStreamStatus {
    return {
      streaming: this._videoStreaming,
      streamId: this._activeStreamId,
      source: this._videoSource,
      preset: this._videoPreset,
      framerate: this._videoFramerate,
      bitrate: this._videoBitrate,
      volume: this._videoVolume,
      startedAt: this._videoStartedAt,
      viewerCount: this._viewers.size,
      viewers: Array.from(this._viewers.values()),
      nowPlaying: this._videoNowPlaying,
      queue: [...this._videoQueue],
      sidecar: null,
      live: this._videoLive !== null,
      liveThumbnailAt: this._videoLive?.thumbnail ? this._videoLive.infoAt : undefined,
    };
  }

  /**
   * Start video streaming to TS6 via WebRTC.
   *
   * `title` is only what people are shown for it in the queue listing; it
   * defaults to the source itself, which is right for a plain URL and wrong
   * only in that a search's original wording is nicer to read.
   */
  async startVideoStream(source: string, preset?: string, framerate?: number, bitrate?: string, title?: string, volume?: number): Promise<void> {
    const limits = (await this.config.getVideoStreamLimits?.()) ?? { total: 1, perServer: 0 };
    if (this._status !== 'connected' && this._status !== 'playing' && this._status !== 'paused') {
      throw botNotConnected();
    }
    if (videoStreamers.has(this)) {
      throw new AppError(409, 'Video stream already active', undefined, 'VIDEO_STREAM_ACTIVE');
    }
    const running = [...videoStreamers].map((bot) => bot.config);
    const here = running.filter((bot) => bot.serverConfigId === this.config.serverConfigId);
    // Whoever operates this bot may know the other bots on the same virtual server
    const known = (bot: VoiceBotConfig) => bot.serverConfigId === this.config.serverConfigId && bot.serverPort === this.config.serverPort;
    if (limits.perServer > 0 && here.length >= limits.perServer) throw new VideoStreamLimitError(limits.perServer, true, here, known);
    if (running.length >= limits.total) throw new VideoStreamLimitError(limits.total, false, running, known);
    videoStreamers.add(this); // no await since the checks above, so simultaneous starts cannot exceed a limit

    this._videoPreset = preset ?? DEFAULT_PRESET;
    const presetConfig = STREAM_PRESETS[this._videoPreset] || STREAM_PRESETS[DEFAULT_PRESET];
    const effectiveFramerate = framerate && framerate > 0
      ? framerate
      : presetConfig.framerate;
    const effectiveBitrate = bitrate?.trim()
      ? bitrate.trim()
      : presetConfig.bitrate;

    this._videoFramerate = effectiveFramerate;
    this._videoBitrate = effectiveBitrate;
    // Unlike frame rate and bitrate this is not part of a preset: how loud a
    // stream should be relative to people talking is a property of the
    // server, not of the picture quality.
    this._videoVolume = volume ?? 100;

    const { stream, startedAt } = await this.openVideoStream().catch(async (err) => {
      await this.endVideoStream().catch(() => { /* report the original failure */ });
      throw err;
    });
    this._activeStreamId = stream.id;
    this._videoStreaming = true;
    this.watchSidecar(startedAt);
    this._videoSource = source;
    this._videoStartedAt = Date.now();

    // Pre-download YouTube/streaming URLs via yt-dlp, then start ffmpeg on the
    // local file (see streaming/video-download.ts for why: real HD quality +
    // no live googlevideo CDN flakiness during playback).
    //
    // The TS6 stream and the sidecar are already running by this point, so a
    // source that turns out to be unplayable has to be cleaned up rather than
    // left behind: otherwise the bot keeps reporting an active stream with
    // nothing in it, and every later attempt is refused with "Video stream
    // already active" until someone thinks to send !stopstream.
    try {
      const resolved = await this.resolveStreamSource(source, presetConfig.height);
      await this.sidecarHttp!.setSource(
        resolved.path,
        presetConfig.width,
        presetConfig.height,
        effectiveFramerate,
        effectiveBitrate,
        resolved.loop,
        this._videoVolume,
        resolved.audioPath,
      );
    } catch (err) {
      if (this._activeStreamId === stream.id) await this.stopVideoStream().catch(() => { /* report the original failure */ });
      throw err;
    }

    console.log(`[VoiceBot ${this.config.id}] Video stream started: ${stream.id}, source: ${source}`);
    this._videoNowPlaying = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      source,
      title: title ?? source,
    };
    this.emit('videoStreamStarted', { streamId: stream.id, source, preset: this._videoPreset });
    this.emit('statusChange', this._status);
  }

  /** Brings up the sidecar and the TeamSpeak stream, up to the server's confirmation. */
  private async openVideoStream(): Promise<{ stream: ActiveStream; startedAt?: number }> {
    // Check if sidecar URL is set (Docker mode — sidecar runs as separate container)
    let sidecarAt: string | number | undefined = process.env.SIDECAR_URL;

    // Docker mode: sidecar is an external service, don't spawn it
    if (!sidecarAt) {
      // Local mode: spawn sidecar binary
      this.sidecarProc = await sharedSidecarProcess({
        binaryPath: this.config.sidecarBinaryPath || process.env.SIDECAR_BINARY_PATH || 'sidecar',
        port: this.config.sidecarPort || 9800,
      }).catch((err) => { throw new AppError(502, `Failed to start sidecar: ${err.message}`); });
      this.sidecarProc.on('exited', this.onSidecarExit);
      sidecarAt = this.sidecarProc.port;
    }

    // Wait for sidecar to be healthy
    const sidecar = new SidecarClient(sidecarAt, String(this.config.id));
    const { startedAt } = await sidecar.waitHealthy();
    const { version, multiStream } = await sidecar.getVersion();
    const [first] = videoStreamers;
    if (multiStream) {
      await sidecar.openStream();
    } else if (first !== this) {
      // It knows one stream only: this one would replace the picture of the first
      throw new AppError(409, `The streaming sidecar (${version}) is too old for several video streams at a time: update it to 4.1.0 or newer`, version, 'VIDEO_SIDECAR_OUTDATED');
    }
    this.sidecarHttp = sidecar; // only now: ending a refused start must not reach the other stream
    console.log(`[VoiceBot ${this.config.id}] Sidecar ready`);
    await this.pushSidecarDebug();

    // Setup stream signaling on the TS3 client (a leftover one from a failed start must not keep listening)
    this.signaling?.dispose();
    this.signaling = new StreamSignaling(this.client);
    // No servernotifyregister here: it is a ServerQuery command, the server refuses it on a
    // voice connection (516 invalid client type) and sends the stream notifications anyway.
    this.setupSignalingListeners();

    // Wait for server to confirm stream
    const streamPromise = new Promise<ActiveStream>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new AppError(502, 'TeamSpeak did not confirm the video stream within 10 seconds')), 10000);
      const handler = (stream: ActiveStream) => {
        if (stream.clid === this.client.getClientId()) {
          clearTimeout(timeout);
          this.signaling!.removeListener('streamStarted', handler);
          resolve(stream);
        }
      };
      this.signaling!.on('streamStarted', handler);
    });

    // Send setupstream command
    this.signaling.sendSetupStream({
      name: `${this.config.nickname} Stream`,
      type: 3,
      bitrate: 4608,
      accessibility: 1,
      mode: 1,
      viewerLimit: 0,
      audio: true,
    });

    return { stream: await streamPromise, startedAt };
  }

  private readonly onSidecarExit = (code: number | null) => this.endOnSidecarLoss(`the streaming sidecar exited (code ${code})`);

  private endOnSidecarLoss(reason: string): void {
    if (!this._videoStreaming) return;
    console.error(`[VoiceBot ${this.config.id}] Ending the video stream: ${reason}`);
    try { this.sendChannelMessage(`Video stream ended: ${reason}`); } catch { /* the stream still ends */ }
    this.stopVideoStream().catch((err) => console.error(`[VoiceBot ${this.config.id}] Ending the video stream failed: ${err.message}`));
  }

  /** A sidecar that restarted has forgotten this stream, and one that is gone does not say so: either ends it here, too. */
  private watchSidecar(startedAt: number | undefined): void {
    let misses = 0;
    let busy = false;
    this._sidecarTimer = setInterval(async () => {
      const sidecar = this.sidecarHttp;
      if (busy || !sidecar) return;
      busy = true;
      const health = await sidecar.getHealth().catch(() => null);
      busy = false;
      if (this.sidecarHttp !== sidecar) return;
      misses = health ? 0 : misses + 1;
      if (health && health.startedAt !== startedAt) this.endOnSidecarLoss('the streaming sidecar was restarted');
      else if (misses >= SIDECAR_MISSES) this.endOnSidecarLoss('the streaming sidecar cannot be reached');
    }, SIDECAR_CHECK_MS);
  }

  /** Remove this bot's own pre-downloaded video temp file, if any. */
  private cleanupVideoTempFile(): void {
    if (!this._videoTempFile) return;
    safeUnlinkStreamTemp(this._videoTempFile);
    this._videoTempFile = null;
  }

  private clearVideoEndTimer(): void {
    if (!this._videoEndTimer) return;
    clearTimeout(this._videoEndTimer);
    this._videoEndTimer = null;
  }

  /**
   * A downloaded clip isn't looped (see resolveStreamSource), so once ffmpeg
   * plays through it there's nothing left to show -- but the sidecar has no
   * way to tell the backend it reached the end. Since we already know the
   * file's real duration from ffprobe, act ourselves once that much time
   * (plus a couple seconds of slack) has passed: move to whatever is queued
   * behind it, or stop the stream when nothing is.
   */
  private scheduleVideoEndStop(durationSec: number): void {
    this.clearVideoEndTimer();
    this._videoEndTimer = setTimeout(() => {
      this._videoEndTimer = null;
      this.advanceVideoQueue().catch((err) => this.emit('error', err));
    }, (durationSec + 2) * 1000);
  }

  get videoQueue(): VideoQueueItem[] {
    return [...this._videoQueue];
  }

  get videoNowPlaying(): VideoQueueItem | null {
    return this._videoNowPlaying;
  }

  /**
   * Append to the stream queue. `position` is what to tell the requester: 1 is
   * what is playing right now, so the first queued entry is 2.
   */
  enqueueVideo(source: string, title: string, requestedBy?: string): VideoQueueItem & { position: number } {
    const item: VideoQueueItem = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      source,
      title,
      requestedBy,
    };
    this._videoQueue.push(item);
    console.log(`[VoiceBot ${this.config.id}] Queued video: ${title}`);
    this.emit('videoQueueChanged', this.videoQueue);
    return { ...item, position: this._videoQueue.length + 1 };
  }

  removeFromVideoQueue(id: string): boolean {
    const idx = this._videoQueue.findIndex((item) => item.id === id);
    if (idx === -1) return false;
    this._videoQueue.splice(idx, 1);
    this.emit('videoQueueChanged', this.videoQueue);
    return true;
  }

  clearVideoQueue(): number {
    const removed = this._videoQueue.length;
    if (removed === 0) return 0;
    this._videoQueue = [];
    this.emit('videoQueueChanged', this.videoQueue);
    return removed;
  }

  /**
   * Cut the current video short and move on. Returns what took its place, or
   * null when the queue was empty and the stream was therefore stopped.
   */
  async skipVideo(): Promise<VideoQueueItem | null> {
    if (!this._videoStreaming) throw noVideoStream();
    this.clearVideoEndTimer();
    return this.advanceVideoQueue();
  }

  /**
   * Move to the next queued video, or stop the stream when there is none.
   *
   * A queued link can have gone stale between being added and its turn coming
   * up - deleted, region-locked, too long - and one such entry must not strand
   * everything behind it, so a failure moves on to the next rather than
   * ending the stream.
   */
  private async advanceVideoQueue(): Promise<VideoQueueItem | null> {
    const streamId = this._activeStreamId;
    while (this._videoQueue.length > 0) {
      const next = this._videoQueue.shift()!;
      this.emit('videoQueueChanged', this.videoQueue);
      try {
        await this.setVideoSource(next.source);
        this._videoNowPlaying = next;
        console.log(`[VoiceBot ${this.config.id}] Advancing to queued video: ${next.title}`);
        this.emit('videoQueueAdvanced', next);
        return next;
      } catch (err: any) {
        if (this._videoEnding || this._activeStreamId !== streamId) return null;
        console.error(`[VoiceBot ${this.config.id}] Skipping unplayable queue entry "${next.title}": ${err.message}`);
        this.emit('videoQueueEntryFailed', { item: next, error: err.message });
      }
    }

    console.log(`[VoiceBot ${this.config.id}] Nothing left in the stream queue, stopping`);
    await this.stopVideoStream();
    return null;
  }

  /**
   * Resolve a stream source to something ffmpeg can read: pre-download
   * YouTube/Twitch URLs to a local file (see video-download.ts), pass
   * anything else through untouched. Tracks the temp file so it can be
   * cleaned up before the next download and when the stream stops, and
   * schedules an auto-stop once a downloaded clip's known duration elapses.
   *
   * `loop` tells the sidecar whether to play the local file on repeat: a
   * downloaded on-demand clip should play once, not loop forever, whereas
   * an admin-provided local file (e.g. an idle/background video) keeps the
   * prior looping behavior.
   */
  private async resolveStreamSource(source: string, maxHeight: number): Promise<{ path: string; loop: boolean; audioPath?: string }> {
    const streamId = this._activeStreamId;
    const maxMinutes = (await this.config.getMaxVideoMinutes?.()) ?? DEFAULT_MAX_VIDEO_MINUTES;
    const liveSettings = await this.config.getLiveSettings?.();
    const { path: filePath, durationSec, live, audioPath } = await downloadVideoForStream(source, maxHeight, maxMinutes * 60, { allowLive: liveSettings?.liveVideoEnabled ?? false });
    const isDownloadedTemp = filePath.includes('.stream-') && filePath.endsWith('.mp4');
    if (this._videoEnding || this._activeStreamId !== streamId) {
      // Stopped during the download
      if (isDownloadedTemp) safeUnlinkStreamTemp(filePath);
      throw new AppError(409, 'The video stream was stopped while the video was still loading', undefined, 'VIDEO_STREAM_STOPPED');
    }

    this.clearVideoEndTimer();
    this.stopVideoLiveWatch();
    if (live) {
      // No end timer, no loop: it plays until skipped, stopped or the channel goes offline
      this.startVideoLiveWatch(source, liveSettings?.liveMaxMinutes ?? 0, filePath, audioPath);
      return { path: filePath, loop: false, audioPath };
    }
    if (isDownloadedTemp) {
      this.cleanupVideoTempFile();
      this._videoTempFile = filePath;
      if (durationSec != null) {
        this.scheduleVideoEndStop(durationSec);
      }
    }
    return { path: filePath, loop: !isDownloadedTemp };
  }

  private startVideoLiveWatch(page: string, maxMinutes: number, mediaUrl: string, audioUrl?: string): void {
    const now = Date.now();
    const watch: VideoLiveWatch = {
      page, mediaUrl, audioUrl, title: page, retries: 0, restartedAt: now, lastPackets: -1, lastChangeAt: now, busy: false, infoAt: 0,
      endsAt: maxMinutes > 0 ? now + maxMinutes * 60_000 : undefined,
    };
    this._videoLive = watch;
    this._videoLiveTimer = setInterval(() => {
      this.checkVideoLive(watch).catch((err) => console.error(`[VoiceBot ${this.config.id}] Live video check failed: ${err.message}`));
    }, VIDEO_LIVE_CHECK_MS);
  }

  private stopVideoLiveWatch(): void {
    if (this._videoLiveTimer) clearInterval(this._videoLiveTimer);
    this._videoLiveTimer = null;
    this._videoLive = null;
  }

  /**
   * The sidecar cannot re-open a live source by itself (its signed address expires), so the
   * backend watches: ffmpeg ended, or no new video packet for LIVE_STALL_MS, counts as broken
   * off. Then the page is looked up again, up to LIVE_MAX_RETRIES times in a row.
   */
  private async checkVideoLive(watch: VideoLiveWatch): Promise<void> {
    if (this._videoLive !== watch || watch.busy || !this.sidecarHttp) return;
    // One check at a time: a slow playlist read or retry must not overlap the next tick
    watch.busy = true;
    try {
      await this.checkVideoLiveOnce(watch);
    } finally {
      watch.busy = false;
    }
  }

  private async checkVideoLiveOnce(watch: VideoLiveWatch): Promise<void> {
    if (!this.sidecarHttp) return;
    if (this._videoNowPlaying?.title) watch.title = this._videoNowPlaying.title;
    if (watch.endsAt && Date.now() >= watch.endsAt) {
      await this.endVideoLive(watch, 'Live stream stopped: it reached the time limit for live streams', 'time_limit');
      return;
    }
    if (Date.now() - watch.infoAt >= LIVE_INFO_REFRESH_MS) {
      watch.infoAt = Date.now();
      void this.refreshVideoLiveInfo(watch); // not awaited: yt-dlp takes a second or two, the checks go on
    }
    // Twitch ad segments come with other timestamps for picture and sound; ffmpeg loses both and
    // does not find back. So ffmpeg pauses while the ad runs and starts fresh on the stream after it.
    const ad = await twitchAdRunning(watch.mediaUrl);
    if (this._videoLive !== watch) return;
    if (ad === true && !watch.ignoreAds) {
      if (watch.adSince === undefined) {
        watch.adSince = Date.now();
        console.log(`[VoiceBot ${this.config.id}] Twitch ad break: showing a notice until it is over`);
        // A notice instead of a black picture, so viewers do not think the stream broke
        const preset = STREAM_PRESETS[this._videoPreset] || STREAM_PRESETS[DEFAULT_PRESET];
        await this.sidecarHttp.showSlate('Twitch ad break - the stream continues right after it', preset.width, preset.height, this._videoBitrate)
          .catch(() => this.sidecarHttp?.stopSource())
          .catch(() => { /* the restart after the ad replaces it anyway */ });
        return;
      }
      if (Date.now() - watch.adSince < LIVE_AD_HOLD_MS) return;
      console.log(`[VoiceBot ${this.config.id}] Twitch ad break longer than ${LIVE_AD_HOLD_MS / 60_000} min: playing the playlist as it is`);
      watch.ignoreAds = true;
    }
    if (watch.adSince !== undefined) {
      watch.adSince = undefined;
      const preset = STREAM_PRESETS[this._videoPreset] || STREAM_PRESETS[DEFAULT_PRESET];
      console.log(`[VoiceBot ${this.config.id}] Twitch ad break over, playing on`);
      await this.sidecarHttp.setSource(watch.mediaUrl, preset.width, preset.height, this._videoFramerate, this._videoBitrate, false, this._videoVolume, watch.audioUrl);
      watch.lastChangeAt = Date.now();
      return;
    }

    const stats = await this.sidecarHttp.getStats();
    if (this._videoLive !== watch) return;
    // An older sidecar reports neither field: then nothing is judged a drop
    if (typeof stats.videoPackets === 'number' && stats.videoPackets !== watch.lastPackets) {
      watch.lastPackets = stats.videoPackets;
      watch.lastChangeAt = Date.now();
    }
    const stalled = typeof stats.videoPackets === 'number' && Date.now() - watch.lastChangeAt > LIVE_STALL_MS;
    if (stats.sourceEnded !== true && !stalled) return;

    try {
      watch.retries = Date.now() - watch.restartedAt >= LIVE_STABLE_MS ? 1 : watch.retries + 1;
      if (watch.retries > LIVE_MAX_RETRIES) {
        const known = watch.lastError instanceof AppError ? watch.lastError : undefined;
        const offline = known?.code === 'LIVE_OFFLINE';
        await this.endVideoLive(watch, offline
          ? 'Live stream ended: the channel went offline'
          : `Live stream ended: it broke off and could not be reached again${known ? ` (${known.message})` : ''}`, offline ? 'offline' : 'unreachable');
        return;
      }
      console.log(`[VoiceBot ${this.config.id}] Live video dropped (${stats.sourceEnded ? 'source ended' : 'no new picture'}), retry ${watch.retries}/${LIVE_MAX_RETRIES}`);
      await new Promise((r) => setTimeout(r, liveRetryDelayMs(watch.retries)));
      if (this._videoLive !== watch || !this.sidecarHttp) return;
      const preset = STREAM_PRESETS[this._videoPreset] || STREAM_PRESETS[DEFAULT_PRESET];
      const live = await resolveLive(watch.page, liveVideoFormat(preset.height));
      if (!live.isLive) throw new AppError(400, 'The channel is not live right now', undefined, 'LIVE_OFFLINE');
      if (this._videoLive !== watch) return;
      await this.sidecarHttp.setSource(live.url, preset.width, preset.height, this._videoFramerate, this._videoBitrate, false, this._videoVolume, live.audioUrl);
      watch.mediaUrl = live.url;
      watch.audioUrl = live.audioUrl;
      watch.adSince = undefined;
      watch.restartedAt = Date.now();
      watch.lastChangeAt = Date.now();
      watch.lastError = undefined;
    } catch (err: any) {
      // The source stays ended, so the next check counts the next attempt; a failed attempt is
      // not a stable stretch, else a long-running stream that went offline retried forever
      watch.lastError = err;
      watch.restartedAt = Date.now();
      console.log(`[VoiceBot ${this.config.id}] Live video retry failed: ${err.message}`);
    }
  }

  /** Ends a live video for good (offline, time limit): tell the channel and move on like the end of a video. */
  private async endVideoLive(watch: VideoLiveWatch, reason: string, code: LiveEndCode): Promise<void> {
    if (this._videoLive !== watch) return;
    this._lastLiveEnd = { title: watch.title, code, at: Date.now() };
    this.stopVideoLiveWatch();
    console.log(`[VoiceBot ${this.config.id}] ${reason}: "${watch.title}"`);
    try { this.sendChannelMessage(`${reason}: ${watch.title}`); } catch { /* the stream still ends */ }
    await this.advanceVideoQueue();
  }

  /** Stop video streaming */
  async stopVideoStream(): Promise<void> {
    if (!this._videoStreaming) return;
    await this.endVideoStream();
  }

  /** One teardown at a time: a second caller waits for the first instead of ending whatever starts after it. */
  private endVideoStream(): Promise<void> {
    return this._videoEnding ??= this.tearDownVideoStream().finally(() => { this._videoEnding = null; });
  }

  private async tearDownVideoStream(): Promise<void> {
    this.clearVideoEndTimer();
    this.stopVideoLiveWatch();
    if (this._sidecarTimer) clearInterval(this._sidecarTimer);
    this._sidecarTimer = null;

    // Remove all viewers from TS6 stream first
    if (this.signaling && this._activeStreamId) {
      for (const [clid] of this._viewers) {
        this.signaling.sendRemoveClient(clid, this._activeStreamId);
      }
    }

    // Stop ffmpeg and close WebRTC peers, all at once so that a sidecar that hangs does not add up its timeouts
    await Promise.allSettled([this.sidecarHttp?.stopSource(), ...[...this._viewers.keys()].map((clid) => this.sidecarHttp?.closePeer(String(clid)))]);
    try { await this.sidecarHttp?.closeStream(); } catch { /* an older sidecar has just ended all there is */ }
    this._viewers.clear();

    // Stop TS6 stream
    if (this.signaling && this._activeStreamId) {
      console.log(`[VoiceBot ${this.config.id}] Sending stopstream: ${this._activeStreamId}`);
      this.signaling.sendStreamStop(this._activeStreamId);
      // Wait for the stopstream command to be sent and ACKed over UDP
      await new Promise((r) => setTimeout(r, 1000));
    }

    // The sidecar process (only in local mode) goes with the last stream
    this.sidecarProc?.removeListener('exited', this.onSidecarExit);
    this.sidecarProc = null;
    if (videoStreamers.size === 1) await stopSharedSidecarProcess();
    this.sidecarHttp = null;

    this._activeStreamId = null;
    this._videoSource = null;
    this._videoStreaming = false;
    videoStreamers.delete(this);
    this._videoStartedAt = null;
    // Stopping is an explicit "that's enough" - anything still queued was
    // meant for this stream, not for whatever someone starts next.
    this._videoQueue = [];
    this._videoNowPlaying = null;
    this.signaling?.dispose();
    this.signaling = null;
    this.cleanupVideoTempFile();

    console.log(`[VoiceBot ${this.config.id}] Video stream stopped`);
    this.emit('videoStreamStopped');
    this.emit('statusChange', this._status);
  }

  /** Change video source while streaming */
  async setVideoSource(source: string): Promise<void> {
    if (!this._videoStreaming || !this.sidecarHttp) {
      throw noVideoStream();
    }
    this._videoSource = source;
    const currentPreset = STREAM_PRESETS[this._videoPreset] || STREAM_PRESETS[DEFAULT_PRESET];
    const resolved = await this.resolveStreamSource(source, currentPreset.height);

    await this.sidecarHttp.setSource(
      resolved.path,
      currentPreset.width,
      currentPreset.height,
      this._videoFramerate,
      this._videoBitrate,
      resolved.loop,
      this._videoVolume,
      resolved.audioPath,
    );
    console.log(`[VoiceBot ${this.config.id}] Video source changed: ${source}`);
    this.emit('videoSourceChanged', source);
  }

  /** Kick a viewer from the video stream */
  async kickVideoViewer(clid: number): Promise<void> {
    if (!this._videoStreaming || !this.signaling || !this._activeStreamId) {
      throw noVideoStream();
    }
    try { await this.sidecarHttp?.closePeer(String(clid)); } catch { /* ignore */ }
    this.signaling.sendRemoveClient(clid, this._activeStreamId);
    this._viewers.delete(clid);
    this.emit('videoViewerLeft', clid);
  }

  /** Hands the "Stream Audio Debug" switch to this bot's sidecar; one that is older or gone is left alone. */
  async pushSidecarDebug(): Promise<void> {
    await this.sidecarHttp?.setDebug(isDebugEnabled('streamAudio')).catch(() => {});
  }

  /** Get WebRTC offer for WebUI preview player */
  async getWebRtcOffer(): Promise<{ sdp: string } | null> {
    if (!this._videoStreaming || !this.sidecarHttp) return null;
    return this.sidecarHttp.createPeer('webui-preview');
  }

  /** Set WebRTC answer from WebUI preview player */
  async setWebRtcAnswer(sdp: string): Promise<void> {
    if (!this.sidecarHttp) throw noVideoStream();
    await this.sidecarHttp.setAnswer('webui-preview', sdp);
  }

  /** Add ICE candidate from WebUI preview player */
  async addWebRtcIceCandidate(candidate: string, sdpMid: string, sdpMLineIndex: number): Promise<void> {
    if (!this.sidecarHttp) throw noVideoStream();
    await this.sidecarHttp.addIceCandidate('webui-preview', candidate, sdpMid, sdpMLineIndex);
  }

  /** TeamSpeak also tells a bot about the streams of other bots, and one client can watch several of them. */
  private isOtherStream(streamId: string | undefined): boolean {
    return !!streamId && !!this._activeStreamId && streamId !== this._activeStreamId;
  }

  private setupSignalingListeners(): void {
    if (!this.signaling) return;

    // One after another: an ICE candidate handled while the answer is still on its
    // way to the sidecar is refused there ("remote description is not set") and lost.
    this.signaling.on('signalingMessage', (msg: SignalingMessage) => {
      this.signalingQueue = this.signalingQueue
        .then(() => this.handleSignalingMessage(msg))
        .catch((err) => console.error(`[VoiceBot ${this.config.id}] signaling error: ${err?.message ?? err}`));
    });

    this.signaling.on('joinStreamRequest', (params: Record<string, string>) => {
      const viewerClid = Number.parseInt(params.clid) || 0;
      const streamId = params.id || this._activeStreamId;
      if (!streamId || !viewerClid || this.isOtherStream(streamId)) return;
      console.log(`[VoiceBot ${this.config.id}] Viewer join request: clid=${viewerClid}`);
      this.handleViewerJoin(viewerClid, streamId)
        .catch((err) => console.error(`[VoiceBot ${this.config.id}] Viewer clid=${viewerClid} got no answer: ${err?.message ?? err}`));
    });

    this.signaling.on('streamClientLeft', (params: Record<string, string>) => {
      if (this.isOtherStream(params.id)) return;
      const clid = Number.parseInt(params.clid) || 0;
      this._awaitingAnswer.delete(clid);
      if (this._viewers.has(clid)) {
        console.log(`[VoiceBot ${this.config.id}] Viewer left: clid=${clid}`);
        this.sidecarHttp?.closePeer(String(clid)).catch(() => { });
        this._viewers.delete(clid);
        this.emit('videoViewerLeft', clid);
      }
    });
  }

  private async handleSignalingMessage(msg: SignalingMessage): Promise<void> {
    const tag = `bot ${this.config.id} clid=${msg.clid ?? '-'}`;
    if (!this.sidecarHttp) {
      logStreamSignaling(`${tag} ${msg.type} dropped: no sidecar connection`);
      return;
    }
    if (this.isOtherStream(msg.streamId)) return;

    switch (msg.type) {
      case 'offer':
      case 'reconnect': {
        // The TS6 client restarts ICE with its own offer ~22 s after its path
        // fails, every 15 s after that, and asks to reconnect after ~75 s. It does
        // not take an answer to its offer, only a fresh reconnectOffer (measured,
        // issue #467); a second respondjoinstreamrequest is refused by the server.
        const what = msg.type === 'offer' ? 'restart offer' : 'reconnect';
        if (!msg.clid || !this._activeStreamId || (msg.type === 'offer' && !this._viewers.has(msg.clid))) {
          logStreamSignaling(`${tag} ${what} dropped: ${!msg.clid ? 'no clid' : !this._activeStreamId ? 'no active stream' : 'not a viewer of this bot'}`);
          break;
        }
        console.log(`[VoiceBot ${this.config.id}] Reconnect from clid=${msg.clid} (${what})`);
        // Its candidates until the next answer belong to the abandoned restart.
        this._awaitingAnswer.add(msg.clid);
        try {
          try { await this.sidecarHttp.closePeer(String(msg.clid)); } catch { /* ignore */ }
          const { sdp } = await this.sidecarHttp.createPeer(String(msg.clid));
          this._viewers.set(msg.clid, { clid: msg.clid, joinedAt: Date.now(), iceState: 'new' });
          this.signaling?.sendSignaling(msg.clid, { cmd: 'reconnectOffer', args: { offer: sdp } }, this._activeStreamId);
        } catch (err: any) {
          console.error(`[VoiceBot ${this.config.id}] reconnect error (clid=${msg.clid}): ${err.message}`);
          logStreamSignaling(`${tag} ${what} refused by the sidecar: ${sidecarRefusalReason(err)}`);
        }
        break;
      }
      case 'answer':
        if (msg.clid) this._awaitingAnswer.delete(msg.clid);
        if (msg.sdp && msg.clid) {
          try {
            const res = await this.sidecarHttp.setAnswer(String(msg.clid), msg.sdp);
            logStreamSignaling(`${tag} ${describeAnswerResult(res)}`);
          } catch (err: any) {
            console.error(`[VoiceBot ${this.config.id}] setAnswer error (clid=${msg.clid}): ${err.message}`);
            logStreamSignaling(`${tag} answer refused by the sidecar: ${sidecarRefusalReason(err)}`);
          }
        } else {
          logStreamSignaling(`${tag} answer dropped: ${msg.sdp ? 'no clid' : 'no SDP'}`);
        }
        break;
      case 'ice_candidate':
        if (msg.clid && this._awaitingAnswer.has(msg.clid)) {
          logStreamSignaling(`${tag} ICE candidate dropped: belongs to the abandoned ICE restart`);
        } else if (msg.candidate && msg.clid) {
          try {
            await this.sidecarHttp.addIceCandidate(
              String(msg.clid),
              msg.candidate,
              msg.sdpMid || '0',
              msg.sdpMlineIndex ?? 0
            );
            logStreamSignaling(`${tag} ICE candidate passed to the sidecar`);
          } catch (err: any) {
            console.error(`[VoiceBot ${this.config.id}] addIceCandidate error (clid=${msg.clid}): ${err.message}`);
            logStreamSignaling(`${tag} ICE candidate refused by the sidecar: ${sidecarRefusalReason(err)}`);
          }
        } else {
          logStreamSignaling(`${tag} ICE candidate dropped: ${msg.candidate ? 'no clid' : 'no candidate'}`);
        }
        break;
    }
  }

  private async handleViewerJoin(viewerClid: number, streamId: string): Promise<void> {
    if (!this.sidecarHttp || !this.signaling || this._videoEnding) return;

    try {
      if (this._viewers.has(viewerClid)) {
        try { await this.sidecarHttp.closePeer(String(viewerClid)); } catch { /* ignore */ }
      }

      const result = await this.sidecarHttp.createPeer(String(viewerClid));

      const viewer: VideoViewerInfo = {
        clid: viewerClid,
        joinedAt: Date.now(),
        iceState: 'new',
      };
      this._viewers.set(viewerClid, viewer);

      this.signaling.sendJoinResponse(viewerClid, streamId, true, result.sdp);
      console.log(`[VoiceBot ${this.config.id}] Viewer accepted: clid=${viewerClid} (${this._viewers.size} total)`);
      this.emit('videoViewerJoined', viewer);
    } catch (err: any) {
      console.error(`[VoiceBot ${this.config.id}] handleViewerJoin error (clid=${viewerClid}): ${err.message}`);
      if (this._videoEnding || this._activeStreamId !== streamId) return; // the stream ended meanwhile, the viewer's client knows
      this._viewers.delete(viewerClid);
      // Without an answer the viewer's TeamSpeak client keeps waiting
      this.signaling?.sendJoinResponse(viewerClid, streamId, false);
      this.sendTextMessage(viewerClid, `You cannot watch the video stream right now: ${err.code === 'VIDEO_PORTS_FULL' ? 'the server has no free connection for another viewer' : 'the streaming sidecar could not set up the connection'}`);
    }
  }
}
