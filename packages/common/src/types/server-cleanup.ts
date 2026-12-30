import type { SnapshotObjectKind } from './snapshot-compare.js';
import type { SnapshotGroupReference } from './snapshot-restore.js';

/** What a clean-up of a virtual server (#714) can remove. permissions: of every group and channel that stays; those of single clients stay. */
export const CLEANUP_SCOPES = ['channels', 'serverGroups', 'channelGroups', 'permissions', 'musicBots'] as const;
export type CleanupScope = typeof CLEANUP_SCOPES[number];

/** POST …/cleanup. Without dryRun it deletes exactly the list of the preview, or nothing. */
export interface ServerCleanupRequest {
  scopes: CleanupScope[];
  dryRun?: boolean;
  /** The preview's: refused when the list would be another one now. */
  hash?: string;
  /** The name of the virtual server, typed by hand. */
  confirmName?: string;
}

export interface ServerCleanupItem {
  kind: SnapshotObjectKind | 'musicBot';
  id: number;
  name: string;
  /** clear: it stays and loses its permissions. */
  action: 'delete' | 'clear';
  /** A channel's parent, 0 at the top level. */
  parent?: number;
  /** clear: how many permissions it has. */
  permissions?: number;
  /** delete, a channel: how many people are in it. TeamSpeak moves them to the default channel. */
  clients?: number;
  /** ready in a preview; skipped: nothing was sent any more after TeamSpeak stopped answering. */
  status: 'ready' | 'done' | 'failed' | 'skipped';
  message?: string;
}

/** default: TeamSpeak refuses to delete it; above-default: the default channel is below it; query-login: a query login has its rights from this group. */
export interface ServerCleanupKept {
  kind: SnapshotObjectKind;
  id: number;
  name: string;
  reason: 'default' | 'above-default' | 'query-login';
}

export interface ServerCleanupResult {
  dryRun: boolean;
  serverName: string;
  hash: string;
  items: ServerCleanupItem[];
  kept: ServerCleanupKept[];
  /** Settings and flows of the manager that name something on the list: they stay and lead nowhere afterwards. */
  references: Array<SnapshotGroupReference & { kind: SnapshotObjectKind; name: string }>;
  backup?: string;
  stopped?: string;
}
