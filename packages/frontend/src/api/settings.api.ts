import api from './client';

export const settingsApi = {
  getYtCookieStatus: () => api.get('/settings/yt-cookies').then((r) => r.data),

  /** How long ended temporary group memberships stay listed (R13, admin). */
  getTemporaryGroupSettings: () =>
    api.get('/settings/temporary-groups').then((r) => r.data as { retentionDays: number; retentionMin: number; retentionMax: number }),
  raidRetention: () =>
    api.get('/settings/raid-protection').then((r) => r.data as { retentionDays: number; retentionMin: number; retentionMax: number }),
  setRaidRetention: (retentionDays: number) =>
    api.put('/settings/raid-protection', { retentionDays }).then((r) => r.data as { retentionDays: number }),
  supportQueueRetention: () =>
    api.get('/settings/support-queue').then((r) => r.data as { retentionDays: number; retentionMin: number; retentionMax: number }),
  /** How many video streams may run at once in the whole manager. */
  videoStreamLimit: () =>
    api.get('/settings/video-streams').then((r) => r.data as { limit: number; max: number }),
  setVideoStreamLimit: (limit: number) =>
    api.put('/settings/video-streams', { limit }).then((r) => r.data as { limit: number; max: number }),
  setSupportQueueRetention: (retentionDays: number) =>
    api.put('/settings/support-queue', { retentionDays }).then((r) => r.data as { retentionDays: number }),
  setTemporaryGroupRetention: (retentionDays: number) =>
    api.put('/settings/temporary-groups', { retentionDays }).then((r) => r.data as { retentionDays: number }),

  uploadYtCookieFile: (file: File) => {
    const formData = new FormData();
    formData.append('cookies', file);
    return api.post('/settings/yt-cookies', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }).then((r) => r.data);
  },

  uploadYtCookieText: (text: string) =>
    api.post('/settings/yt-cookies', { text }).then((r) => r.data),

  deleteYtCookies: () => api.delete('/settings/yt-cookies').then((r) => r.data),

  getDebugFlags: (): Promise<{ voice: boolean; rankCheck: boolean; query: boolean; streamSignaling: boolean; streamAudio: boolean }> =>
    api.get('/settings/debug-flags').then((r) => r.data),

  setDebugFlag: (name: 'voice' | 'rankCheck' | 'query' | 'streamSignaling' | 'streamAudio', enabled: boolean) =>
    api.put(`/settings/debug-flags/${name}`, { enabled }).then((r) => r.data),

  getClientIp: (): Promise<ClientIpDiagnostics> =>
    api.get('/settings/client-ip').then((r) => r.data),

  resetRadioStationIds: (): Promise<{ deletedCount: number }> =>
    api.post('/settings/reset-radio-station-ids').then((r) => r.data),

  resetMusicBotIds: (): Promise<{ deletedCount: number }> =>
    api.post('/settings/reset-music-bot-ids').then((r) => r.data),

  getScheduledRestart: (): Promise<ScheduledRestartConfig> =>
    api.get('/settings/scheduled-restart').then((r) => r.data),

  setScheduledRestart: (config: ScheduledRestartConfig): Promise<ScheduledRestartConfig> =>
    api.put('/settings/scheduled-restart', config).then((r) => r.data),

  getOidc: (): Promise<OidcSettings> =>
    api.get('/settings/oidc').then((r) => r.data),

  setOidc: (config: OidcSettingsInput): Promise<OidcSettings> =>
    api.put('/settings/oidc', config).then((r) => r.data),

  getMusicCacheSettings: (): Promise<MusicCacheSettings> =>
    api.get('/settings/music-cache').then((r) => r.data),

  setMusicCacheSettings: (config: MusicCacheSettings): Promise<MusicCacheSettings> =>
    api.put('/settings/music-cache', config).then((r) => r.data),


  getUserHistorySettings: (): Promise<UserHistorySettingsResponse> =>
    api.get('/settings/user-history').then((r) => r.data),

  setUserHistorySettings: (config: UserHistorySettings): Promise<UserHistorySettingsResponse> =>
    api.put('/settings/user-history', config).then((r) => r.data),

  getBotLogSettings: (): Promise<BotLogSettingsResponse> =>
    api.get('/settings/bot-logs').then((r) => r.data),

  setBotLogSettings: (config: BotLogSettings): Promise<BotLogSettingsResponse> =>
    api.put('/settings/bot-logs', config).then((r) => r.data),

  getWebhookSettings: (): Promise<WebhookSettingsResponse> =>
    api.get('/settings/webhooks').then((r) => r.data),

  setWebhookSettings: (values: WebhookSettings): Promise<WebhookSettingsResponse> =>
    api.put('/settings/webhooks', values).then((r) => r.data),

  getWebguiTheme: (): Promise<{ preset: AccentPreset }> =>
    api.get('/settings/webgui-theme').then((r) => r.data),

  setWebguiTheme: (preset: AccentPreset): Promise<{ preset: AccentPreset }> =>
    api.put('/settings/webgui-theme', { preset }).then((r) => r.data),

  getWebguiBaseTheme: (): Promise<{ theme: BaseTheme }> =>
    api.get('/settings/webgui-base-theme').then((r) => r.data),

  setWebguiBaseTheme: (theme: BaseTheme): Promise<{ theme: BaseTheme }> =>
    api.put('/settings/webgui-base-theme', { theme }).then((r) => r.data),

  getWebguiDesign: (): Promise<{ design: Design }> =>
    api.get('/settings/webgui-design').then((r) => r.data),

  setWebguiDesign: (design: Design): Promise<{ design: Design }> =>
    api.put('/settings/webgui-design', { design }).then((r) => r.data),

  /** Reading the current value needs no login, see publicConfigApi. */
  setPrivacyNotice: (enabled: boolean): Promise<{ enabled: boolean }> =>
    api.put('/settings/privacy-notice', { enabled }).then((r) => r.data),

  getGithubToken: (): Promise<{ hasToken: boolean }> =>
    api.get('/settings/github-token').then((r) => r.data),

  setGithubToken: (token: string): Promise<{ hasToken: boolean }> =>
    api.put('/settings/github-token', { token }).then((r) => r.data),

  deleteGithubToken: (): Promise<{ hasToken: boolean }> =>
    api.delete('/settings/github-token').then((r) => r.data),
};

/** How the request that fetched this reached the backend, and whom the backend takes for the client. */
export interface ClientIpDiagnostics {
  /** The address the backend takes for the visitor (what the login rate limit keys on). */
  ip: string;
  socketAddress: string | null;
  forwardedFor: string | null;
  realIp: string | null;
  trustProxy: {
    description: string;
    /** The setting as it is written in `.env`. */
    envValue: string;
    fromEnv: boolean;
    warning: string | null;
  };
  /** Nearest to the backend first: the connection itself, then X-Forwarded-For from its last entry back. */
  chain: Array<{
    address: string;
    origin: 'socket' | 'forwarded';
    scope: 'public' | 'private' | 'loopback' | 'unknown';
  }>;
  /** The TRUST_PROXY hop count that would make the backend take the first public address for the visitor; null if there is none. */
  suggestedHops: number | null;
}

export const ACCENT_PRESETS =['violet', 'teal', 'red', 'blue', 'yellow', 'green', 'orange', 'pink', 'cyan', 'lime'] as const;
export type AccentPreset = (typeof ACCENT_PRESETS)[number];

/**
 * The structural background/surface palette - independent of (and combinable with) the
 * accent preset above. A base theme also decides whether the app renders light or dark,
 * which is why these two lists are kept separate: the UI store derives the `.dark` class
 * from which list the selected theme is in.
 */
export const DARK_BASE_THEMES = ['command-deck', 'oled', 'graphite', 'carbon', 'frost', 'deep-forest', 'petrol'] as const;
export const LIGHT_BASE_THEMES = ['daylight', 'paper', 'frost-light', 'chalk'] as const;
export type BaseTheme = (typeof DARK_BASE_THEMES)[number] | (typeof LIGHT_BASE_THEMES)[number];

export function isDarkBaseTheme(theme: BaseTheme): boolean {
  return (DARK_BASE_THEMES as readonly string[]).includes(theme);
}

/**
 * The accent that suits each base theme. Only ever offered as a one-click suggestion when
 * the theme changes - never applied silently, since the accent is the user's own choice.
 */
export const RECOMMENDED_ACCENT: Record<BaseTheme, AccentPreset> = {
  'command-deck': 'violet',
  oled: 'cyan',
  graphite: 'violet',
  carbon: 'orange',
  frost: 'blue',
  'deep-forest': 'lime',
  petrol: 'yellow',
  daylight: 'teal',
  paper: 'orange',
  'frost-light': 'blue',
  chalk: 'yellow',
};

/**
 * The layout and typography - a third axis, independent of base theme and accent.
 * Cockpit is the original dense look (sidebar, tiles); Lounge is typographic, with a
 * two-row top navigation and ruled sections instead of cards.
 */
export const DESIGNS = ['cockpit', 'lounge'] as const;
export type Design = (typeof DESIGNS)[number];

export interface OidcSettings {
  enabled: boolean;
  issuer: string;
  clientId: string;
  buttonLabel: string;
  hasClientSecret: boolean;
}

export interface OidcSettingsInput {
  enabled: boolean;
  issuer: string;
  clientId: string;
  /** Empty string means "keep the existing secret unchanged". */
  clientSecret: string;
  buttonLabel: string;
}

export interface MusicCacheSettings {
  keepPlayedSongs: boolean;
}

/** What `!stream <url>` falls back to when nobody names a preset. */
export interface StreamDefaults {
  preset: string;
  framerate: number;
  bitrate: string;
  /** Percent the source's own audio is scaled by; 100 leaves it alone. */
  volume: number;
  /** Minutes a running stream may have no viewer before it is ended; 0 = never. */
  idleStopMinutes: number;
  /** Longest YouTube/Twitch video a stream accepts, in minutes (1-240, 15 unless raised). */
  maxVideoMinutes: number;
  /** Whether a music bot plays a channel that is live right now (sound only). */
  liveAudioEnabled: boolean;
  /** Whether a video stream plays a channel that is live right now. */
  liveVideoEnabled: boolean;
  /** Longest a live session runs before the bot ends it, in minutes; 0 = no limit. */
  liveMaxMinutes: number;
  /** Video streams that may run at once on this connection; 0 = only the limit of the whole manager counts. */
  maxStreams: number;
}

/** The part of the stream defaults that describes the picture and sound of a stream being started. */
export type StreamQuality = Omit<StreamDefaults, 'idleStopMinutes' | 'maxVideoMinutes' | 'liveAudioEnabled' | 'liveVideoEnabled' | 'liveMaxMinutes' | 'maxStreams'>;

export interface StreamPreset {
  /** The name !stream accepts, e.g. `720p`. */
  name: string;
  label: string;
  width: number;
  height: number;
  bitrate: string;
  framerate: number;
}

export interface StreamDefaultsResponse extends StreamDefaults {
  /** What the app ships with, so the form can offer a way back. */
  builtIn: StreamDefaults;
  presets: StreamPreset[];
}

/** How the long-term user-count history (Statistics -> History) is recorded. */
export interface UserHistorySettings {
  /** Seconds between two measurements. */
  intervalSeconds: number;
  /** How many days of history are kept. */
  retentionDays: number;
}

export interface UserHistorySettingsResponse extends UserHistorySettings {
  /** What the app ships with, so the form can offer a way back. */
  defaults: UserHistorySettings;
  /** The intervals the backend accepts, in seconds. */
  intervalOptions: number[];
  retentionBounds: { min: number; max: number };
}

/** How long the bot-flow execution history (BotExecution + BotExecutionLog) is kept. */
export interface BotLogSettings {
  retentionDays: number;
  /** Largest number of rows kept in the execution and the log table each. */
  maxRows: number;
  /** Executions of one flow that may run at once; further triggers are dropped. */
  maxConcurrentPerFlow: number;
  /** Longest total runtime of one execution in minutes; 0 = no limit. */
  maxRuntimeMinutes: number;
  /** Seconds between two reads of the client list for the recording triggers. */
  recordingPollSeconds: number;
  /** Saved versions kept per flow (#48). */
  flowVersionsKept: number;
}

/** Limits on incoming webhook calls, checked before the body is read. */
export interface WebhookSettings {
  bodyLimitKb: number;
  /** Calls with a matching secret per address and minute. */
  validPerMinute: number;
  /** Calls to an unknown path or with a wrong secret per address and minute. */
  failedPerMinute: number;
  /** Whether a secret sent as ?secret= in the address is still accepted. */
  allowQuerySecret: boolean;
}

export type WebhookLimit = 'bodyLimitKb' | 'validPerMinute' | 'failedPerMinute';

export interface WebhookSettingsResponse extends WebhookSettings {
  defaults: WebhookSettings;
  bounds: Record<WebhookLimit, { min: number; max: number }>;
}

export interface BotLogSettingsResponse extends BotLogSettings {
  defaults: BotLogSettings;
  bounds: {
    retentionMin: number; retentionMax: number; maxRowsMin: number; maxRowsMax: number;
    maxConcurrentMin: number; maxConcurrentMax: number;
    maxRuntimeMin: number; maxRuntimeMax: number;
    recordingPollMin: number; recordingPollMax: number;
    flowVersionsKeptMin: number; flowVersionsKeptMax: number;
  };
  /** Current row counts, for the panel. */
  executionCount: number;
  logCount: number;
}

export interface ScheduledRestartConfig {
  backendEnabled: boolean;
  sidecarEnabled: boolean;
  time: string;
  days: number[];
}
