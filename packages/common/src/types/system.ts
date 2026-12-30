/** `reconnecting`: retried by itself. `refused`: not tried again until something changes, `detail` says why. `unused`: nothing needs it. */
export type SshSessionState = 'connected' | 'reconnecting' | 'refused' | 'noLogin' | 'unused';

export interface SshSessionStatus {
  state: SshSessionState;
  /** Why it is not connected, in the server's or the network's own words. */
  detail?: string;
}

/** The SSH event connections of one virtual server; `sid` is null for a server connection nothing watches. */
export interface SystemSshRow {
  configId: number;
  connectionName: string;
  sid: number | null;
  /** The bot flows' own session, plus one per channel whose chat commands they listen to. */
  flows: SshSessionStatus & { commandListeners: number; commandListenersConnected: number };
  journal: SshSessionStatus;
}

/** The flow figures of one virtual server that has any. */
export interface SystemFlowRow {
  configId: number;
  sid: number;
  flows: number;
  dropped24h: number;
}

/** GET /api/system: how the manager itself is doing (admins only). */
export interface SystemStatus {
  database: { reachable: boolean; error?: string; sizeBytes: number; /** null when the file system does not say. */ freeBytes: number | null };
  flowEngine: { running: boolean; /** Flows that are switched on. */ flows: number; /** Triggers of the last 24 hours not run because the flow was at its limit. */ dropped24h: number; servers: SystemFlowRow[] };
  /** `disabled`: no sidecar service is set up, a process of its own starts with a video stream. */
  sidecar: { state: 'running' | 'off' | 'disabled'; version: string | null; detail?: string };
  ssh: SystemSshRow[];
  /** The backend process alone: not the host, not the container, not the ffmpeg and yt-dlp it starts. */
  process: { version: string | null; uptimeSeconds: number; rssBytes: number; /** 100 = one CPU core busy; null in the first seconds. */ cpuPercent: number | null };
}
