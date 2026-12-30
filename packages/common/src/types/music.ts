// === Music / Voice Bot Types ===

export type VoiceBotStatus = 'stopped' | 'starting' | 'connected' | 'playing' | 'paused' | 'error';

/** Why the TeamSpeak server refused a bot's connection, as far as it said so.
 * 'flood' is the server's flood protection (reported as a ban, but no ban
 * exists and it lifts by itself); 'banned' is a real ban; 'permission' is a
 * missing permission (TS error 2568) while connecting; 'securityLevel' is an
 * identity below the server's needed security level (519); 'clones' means the
 * bot's unique ID is already connected as often as the server allows (521);
 * 'nickname' is a name outside TeamSpeak's 3 to 30 characters (1541). */
export type BotFailureKind = 'flood' | 'banned' | 'password' | 'serverFull' | 'permission' | 'securityLevel' | 'clones' | 'nickname' | 'other';

/** Highest security level a bot's identity can be raised to in the panel (#552): more than half a day on one core. */
export const IDENTITY_RAISE_MAX_LEVEL = 36;

/** Raising a bot identity's security level by hand (#552). One raise runs at a time per instance. */
export interface IdentityRaiseStatus {
  /** The bot whose identity is being raised right now, or null when none is. */
  runningBotId: number | null;
  /** This bot's identity: its security level now (raised levels are saved as they are found). */
  level: number;
  /** Level aimed at, while this bot's raise runs. */
  target: number | null;
  startedAt: string | null;
  /** How this bot's last raise ended, until the next one starts. */
  lastOutcome: 'reached' | 'cancelled' | 'failed' | null;
}

/** Something a connected bot sent that the server refused for a missing
 * permission (TS error 2568). The connection stays up; this is only shown. */
export interface BotDeniedAction {
  action: 'privateMessage' | 'channelMessage' | 'joinChannel' | 'other';
  /** Name of the missing permission (e.g. i_channel_join_power), or its id when no name could be looked up. */
  permission: string;
  /** ISO time of the refusal. */
  at: string;
}

/** What a music bot that is not connected is doing about it. Absent (null)
 * when there is nothing to report: connected, or stopped on purpose. */
export interface BotConnectionInfo {
  /** 'connecting': an attempt is running right now. 'retrying': waiting for
   * the next automatic attempt. 'failed': no further automatic attempts -
   * the refusal is final or the retries ran out; Start tries again. */
  phase: 'connecting' | 'retrying' | 'failed';
  /** Number of the automatic retry this refers to; 0 for the first attempt (Start, or boot). */
  attempt: number;
  maxAttempts: number;
  /** The bot goes on until the server lets it in (keepReconnecting): `maxAttempts` does not apply. */
  endless: boolean;
  /** ISO time the next automatic attempt starts; only while 'retrying'. */
  nextAttemptAt: string | null;
  kind: BotFailureKind;
  /** The server's (or the network's) own words for the last failure; '' before any. */
  reason: string;
}

/** What a bot starts playing on its own right after it connects (manual
 * Start, autoStart at boot, or an automatic reconnect) - "none" leaves it
 * idle, same as before this existed. */
export type AutoplayMode = 'none' | 'song' | 'radio';

/** Operating system a music bot reports to the server; each has its own signed client version. */
export type ClientPlatform = 'Linux' | 'Windows';
export const CLIENT_PLATFORMS: readonly ClientPlatform[] = ['Linux', 'Windows'];

export interface MusicBotSummary {
  id: number;
  name: string;
  serverConfigId: number;
  serverConfig?: { id: number; name: string; host: string };
  nickname: string;
  serverPassword: string | null;
  defaultChannel: string | null;
  channelPassword: string | null;
  voicePort: number;
  volume: number;
  autoStart: boolean;
  descriptionTemplate: string | null;
  autoplayMode: AutoplayMode;
  autoplaySongId: number | null;
  autoplayRadioStationId: number | null;
  /** Minutes alone in its channel before the bot pauses; 0 = never. */
  idlePauseMinutes: number;
  /** !voteskip: listeners in the bot's channel can vote the current track away. */
  voteSkipEnabled: boolean;
  /** Votes needed: more than this share (%) of the people in the channel... */
  voteSkipPercent: number;
  /** ...and at least this many. */
  voteSkipMinVotes: number;
  /** Posts a short !voteskip reminder to the channel on every new track. */
  voteSkipHint: boolean;
  /** Fair queue: requests take turns per requester instead of first come, first served. */
  fairQueue: boolean;
  /** After the ten automatic attempts, go on every five minutes until the server lets the bot in (#705). */
  keepReconnecting: boolean;
  /** Loudness normalization: songs and radio play at about loudnessTargetLufs; live streams stay unchanged. */
  normalizeLoudness: boolean;
  loudnessTargetLufs: number;
  /** Operating system the bot reports to the server (client info). */
  clientPlatform: ClientPlatform;
  /** Requests per TeamSpeak client (#704): at most requestLimitCount in requestLimitMinutes; 0 = no limit. */
  requestLimitCount: number;
  requestLimitMinutes: number;
  /** Titles one TeamSpeak client may have waiting in the queue at once; 0 = no limit. */
  requestQueueMax: number;
  /** Comma-separated server group IDs that are free of the limits and of the blocklist. */
  requestExemptGroups: string;
  hasAvatar: boolean;
  /** The bot's TeamSpeak unique ID (client_unique_identifier); null when it has no stored identity. */
  uid: string | null;
  /** Security level of that identity (#552); null without one. */
  securityLevel: number | null;
  status: VoiceBotStatus;
  connection: BotConnectionInfo | null;
  nowPlaying: QueueItemInfo | null;
  createdAt: string;
}

export interface MusicBotDetail extends MusicBotSummary {
  updatedAt: string;
  playbackProgress: { position: number; duration: number } | null;
}

export interface CreateMusicBotRequest {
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
  autoplayMode?: AutoplayMode;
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
}

export interface UpdateMusicBotRequest {
  name?: string;
  nickname?: string;
  serverPassword?: string;
  defaultChannel?: string;
  channelPassword?: string;
  voicePort?: number;
  volume?: number;
  autoStart?: boolean;
  descriptionTemplate?: string;
  autoplayMode?: AutoplayMode;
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
}

// === Song Types ===

export interface SongInfo {
  id: number;
  title: string;
  artist: string | null;
  duration: number | null;
  filePath: string;
  source: 'local' | 'youtube' | 'url';
  sourceUrl: string | null;
  fileSize: number | null;
  mediaType: 'audio' | 'video';
  serverConfigId: number;
  createdAt: string;
}

export interface QueueItemInfo {
  id: string;
  title: string;
  artist?: string;
  duration?: number;
  source: string;
  streamUrl?: string;
  /** Live only: the stream has a preview picture (served by GET /music-bots/:id/live-thumbnail). */
  thumbnail?: string;
  /** Live only: when title and preview picture were last looked up (ms epoch). */
  liveInfoAt?: number;
}

export type RepeatMode = 'off' | 'track';

export interface PlaybackState {
  status: VoiceBotStatus;
  connection?: BotConnectionInfo | null;
  /** The last action the server refused this connection, null when none since it connected. */
  deniedAction?: BotDeniedAction | null;
  nowPlaying: QueueItemInfo | null;
  position: number;
  duration: number;
  volume: number;
  queue: QueueItemInfo[];
  currentIndex: number;
  shuffle: boolean;
  repeat: RepeatMode;
  isStreaming?: boolean;
  /** The running !voteskip vote on the current track; null when there is none. */
  voteSkip?: { votes: number; needed: number; vetoed: boolean } | null;
}

// === Playlist Types ===

export interface PlaylistSummary {
  id: number;
  name: string;
  musicBotId: number | null;
  songCount: number;
  createdAt: string;
}

export interface PlaylistDetail extends PlaylistSummary {
  songs: (SongInfo & { position: number })[];
}

// === YouTube Types ===

export interface YouTubeSearchResult {
  id: string;
  title: string;
  artist: string;
  duration: number;
  thumbnail: string;
}

// === Radio Station Types ===

export interface RadioStationInfo {
  id: number;
  name: string;
  url: string;
  genre: string | null;
  imageUrl: string | null;
  serverConfigId: number;
}

export interface RadioPreset {
  name: string;
  url: string;
  genre: string;
}

/** A station of the shared library (#553): built in (id null, can only be hidden) or the instance's own. */
export interface RadioLibraryEntry {
  id: number | null;
  name: string;
  url: string;
  genre: string | null;
  builtIn: boolean;
  hidden: boolean;
}

export interface YouTubeUrlInfo {
  type: 'video' | 'playlist';
  items: YouTubeSearchResult[];
}

// === Video Streaming Types ===

export type VideoStreamPresetKey = '480p' | '720p' | '1080p';

export interface VideoStreamPreset {
  label: string;
  width: number;
  height: number;
  bitrate: string;
  framerate: number;
}

export interface VideoStreamStatus {
  streaming: boolean;
  streamId: string | null;
  source: string | null;
  preset: string;
  startedAt: number | null;
  viewerCount: number;
  viewers: VideoViewerInfo[];
  sidecar: { videoPort: number; audioPort: number } | null;
}

export interface VideoViewerInfo {
  clid: number;
  joinedAt: number;
  iceState: string;
}

export interface StartVideoStreamRequest {
  source: string;
  preset?: VideoStreamPresetKey;
}

export interface SetVideoSourceRequest {
  source: string;
}

// === Music requests: blocklist and favorites (#704) ===

/** word: in title or artist; domain: a site with its subdomains; channel: a YouTube channel; url: one exact link. */
export const MUSIC_BLOCK_KINDS = ['word', 'domain', 'channel', 'url'] as const;
export type MusicBlockKind = (typeof MUSIC_BLOCK_KINDS)[number];

export interface MusicBlockEntryInfo {
  id: number;
  kind: MusicBlockKind;
  value: string;
  createdAt: string;
}

export const MUSIC_BLOCKLIST_MAX = 500;
/** Favorites one TeamSpeak client may keep per server connection. */
export const MUSIC_FAVORITES_MAX = 200;
export const REQUEST_LIMIT_COUNT_MAX = 1000;
export const REQUEST_LIMIT_MINUTES_MAX = 1440;

// === Chat Command Permissions (DomeNinchen/ts6-orbit#184) ===

/**
 * Every "!command" the MusicBot chat handler recognizes and can individually
 * restrict, by its canonical name - aliases that dispatch to the same
 * handler (e.g. !skip/!next) share one entry here and one permission row on
 * the backend (see COMMAND_ALIASES in voice/music-command-handler.ts). This
 * list is the single source of truth for the permissions UI; keep it in
 * sync with MUSIC_COMMANDS there when a command is added or removed.
 */
export const RESTRICTABLE_COMMANDS: { command: string; label: string }[] = [
  { command: 'play', label: '!play / !playfav' },
  { command: 'stop', label: '!stop' },
  { command: 'pause', label: '!pause' },
  { command: 'skip', label: '!skip / !next' },
  { command: 'voteskip', label: '!voteskip' },
  { command: 'veto', label: '!veto' },
  { command: 'prev', label: '!prev' },
  { command: 'vol', label: '!vol / !volume' },
  { command: 'np', label: '!np / !nowplaying' },
  { command: 'queue', label: '!queue / !add' },
  { command: 'fav', label: '!fav / !favs' },
  { command: 'radio', label: '!radio' },
  { command: 'stream', label: '!stream' },
  { command: 'streamqueue', label: '!streamqueue' },
  { command: 'streamskip', label: '!streamskip' },
  { command: 'stopstream', label: '!stopstream' },
  { command: 'viewers', label: '!viewers' },
];

/**
 * Commands that stay usable by everyone when no explicit restriction is
 * configured for them. Every other command in RESTRICTABLE_COMMANDS
 * defaults the other way - unusable by anyone until an admin explicitly
 * assigns at least one group - so a fresh deployment doesn't silently open
 * up privileged commands (!stop, !skip, !queue, ...) before an admin has
 * had a chance to configure this feature at all.
 */
export const OPEN_BY_DEFAULT_COMMANDS: ReadonlySet<string> = new Set(['play', 'stream', 'np', 'voteskip', 'fav']);

export interface BotCommandPermissionInfo {
  id: number;
  serverConfigId: number;
  command: string;
  allowedGroupIds: string;
  createdAt: string;
  updatedAt: string;
}

export interface CommandPermissionsResponse {
  permissions: BotCommandPermissionInfo[];
  adminGroupIds: string[];
}

/** Largest file the music library accepts per upload, in MB (checked by the backend, shown by the frontend). */
export const MUSIC_UPLOAD_MAX_MB = 500;
