// Bringing single server/channel groups (stage 3) and channels (stage 4) back from a snapshot:
// created again with normal commands under the caller's rights, so they get NEW ids. Which new id an
// old one got is stored; what still points at the old id (manager settings, bot flows) is listed and
// switched to the new one place by place, only when the admin ticks it.
import type { SnapshotCompareSource, SnapshotObjectKind, SnapshotPermValue } from './snapshot-compare.js';

export type SnapshotGroupKind = 'serverGroup' | 'channelGroup';

/** TeamSpeak's limit for a group name (servergroupadd answers 1541 above it). */
export const GROUP_NAME_MAX = 30;
/** TeamSpeak's limit for a channel name (41 characters answer 1541, measured on 6.0.0-beta13.1). */
export const CHANNEL_NAME_MAX = 40;

export interface SnapshotRestoreChannelChoice {
  /** The channel's id in the snapshot. */
  id: number;
  /** When the name is taken under the same parent: create it under this name instead of skipping it. */
  newName?: string;
  /** A channel that had a password: TeamSpeak keeps only a hash, which cannot be set again - a new one, or none. */
  password?: string;
}

export interface SnapshotRestoreGroupChoice {
  kind: SnapshotGroupKind;
  /** The group's id in the snapshot. */
  id: number;
  /** When the name is taken on the server: create the group under this name instead of skipping it. */
  newName?: string;
}

/**
 * Stage 4b: set single permissions and fields of a group or channel that still exists back to the
 * snapshot. A permission the snapshot does not have is removed. Keys as the comparison names them.
 */
export interface SnapshotResetChoice {
  kind: SnapshotObjectKind;
  id: number;
  perms?: string[];
  fields?: string[];
}

/**
 * Fields that cannot be set back this way: the place in the tree (move the channel instead), the
 * password (only a hash is in the snapshot) and the default channel (it would move the server's default).
 */
export const SNAPSHOT_RESET_EXCLUDED_FIELDS: readonly string[] = ['parent', 'below', 'channel_flag_password', 'channel_flag_default'];

export interface SnapshotResetOutcome {
  kind: SnapshotObjectKind;
  id: number;
  /** The object's name now. */
  name: string;
  item: 'perm' | 'field';
  key: string;
  /** What it is (or would be) set to; null = the permission is removed. */
  to: string | SnapshotPermValue | null;
  status: 'ready' | 'ok' | 'skipped' | 'failed';
  reason?: 'not-resettable' | 'object-gone' | 'not-in-snapshot';
  message?: string;
}

export interface SnapshotRestoreRequest {
  /** The snapshot to take the groups from (a file or a backup; not the live server). */
  source: SnapshotCompareSource;
  groups?: SnapshotRestoreGroupChoice[];
  /** Deleted parents are always added (a channel needs its parent); deleted subchannels only when listed. */
  channels?: SnapshotRestoreChannelChoice[];
  /** Single permissions and fields of existing groups and channels to set back. */
  reset?: SnapshotResetChoice[];
  /** Also add the members of the groups again (only those still in the client database). Off by default. */
  members?: boolean;
  /** Preview only: nothing is created and no backup is taken. */
  dryRun?: boolean;
  /** Restore although the automatic backup before it failed (the dialog's explicit choice). */
  skipBackup?: boolean;
}

/**
 * Why a place cannot be switched to the new id. taken: the new id is already there (a list would hold
 * it twice). several-servers: the setting belongs to the whole connection, which has more than one
 * virtual server. by-hand: the number stands in a condition where it may mean something else.
 * not-allowed: the setting does not take the new group (it is protected, or the default group).
 */
export type SnapshotSwitchBlock = 'taken' | 'several-servers' | 'by-hand' | 'not-allowed';

/** A place in the manager that names the old id of a group or channel of this virtual server. */
export interface SnapshotGroupReference {
  where: 'protected-group' | 'temporary-group' | 'support-queue' | 'raid-protection' | 'rank-system' | 'portal' | 'portal-channel' | 'moderation' | 'online-count' | 'dashboard-tile'
    | 'command-permission' | 'command-admin-group' | 'flow' | 'music-bot' | 'widget';
  /** Which one: a flow's name and node, a support queue's name, a user. '' when there is only one. */
  detail: string;
  /** The setting in it that holds the id, e.g. supporterGroupIds. */
  field?: string;
  /** Names the place when it is to be switched. */
  key: string;
  blocked?: SnapshotSwitchBlock;
}

/** POST …/snapshot/switch-references: the ticked places (their `key`) per object. The new id comes from the stored assignment. */
export interface SnapshotSwitchRequest {
  items: Array<{ kind: SnapshotObjectKind; oldId: number; places: string[] }>;
}

export interface SnapshotSwitchOutcome extends SnapshotGroupReference {
  kind: SnapshotObjectKind;
  oldId: number;
  newId?: number;
  status: 'switched' | 'skipped' | 'failed';
  /**
   * skipped: a block as above, or gone = the place no longer names the old id, still-exists = the old
   * object is on the server, no-new-id = it was not brought back (or that one is gone too), ambiguous =
   * it was brought back more than once.
   */
  reason?: SnapshotSwitchBlock | 'gone' | 'still-exists' | 'no-new-id' | 'ambiguous';
  message?: string;
}

export interface SnapshotSwitchResult {
  outcomes: SnapshotSwitchOutcome[];
}

export interface SnapshotRestorePermFailure {
  perm: string;
  message: string;
  /**
   * The manager's own reason, for the interface to translate. group-missing: a client's channel group is not on
   * the server. group-ambiguous: it was brought back more than once. stopped: TeamSpeak refused or did not answer something every client needs
   * (`message`), so the clients after it were not tried.
   */
  reason?: 'group-missing' | 'group-ambiguous' | 'stopped';
}

export interface SnapshotRestoreOutcome {
  kind: SnapshotObjectKind;
  /** The id in the snapshot. */
  oldId: number;
  /** The name in the snapshot. */
  name: string;
  /**
   * preview: `ready` (would be created), `name-taken` (needs a choice: skip or another name).
   * run: `created`, `skipped`, `failed`.
   */
  status: 'ready' | 'name-taken' | 'created' | 'skipped' | 'failed';
  /**
   * skipped: why. already-restored: it is on the server under `newId` since an earlier restore.
   * ambiguous: it (or the channel above it) was brought back more than once.
   */
  reason?: 'name-taken' | 'still-exists' | 'already-restored' | 'ambiguous' | 'not-in-snapshot' | 'invalid-name' | 'parent-missing' | 'password-undecided';
  /** failed: TeamSpeak's error text. */
  message?: string;
  /** The name it was (or would be) created under, when not the snapshot's. */
  createdAs?: string;
  newId?: number;
  permissions: number;
  /** Permissions that could not be set; the group is kept. */
  permFailures?: SnapshotRestorePermFailure[];
  /**
   * Groups: members in the snapshot; with `members`, how many were added again / are no longer in the client
   * database / failed. Channel groups: in the channels that are on the server; kept = has another channel group there by now.
   */
  members?: { inSnapshot: number; added?: number; missing?: number; failed?: number; kept?: number; /** Why the first one failed. */ message?: string };
  /**
   * Channels: clients with a channel group or permissions of their own in it. A run gives them back: how many
   * have everything again / are no longer in the client database, and what TeamSpeak refused.
   */
  clients?: { inSnapshot: number; restored?: number; missing?: number; failures?: SnapshotRestorePermFailure[] };
  references: SnapshotGroupReference[];
  /** Channels: `parent` = added because its parent was deleted too (always restored with it); `child` = a deleted subchannel the preview offers (can be left out). */
  role?: 'parent' | 'child';
  /** Channels: the parent's id in the snapshot (0 = top level). */
  parentOldId?: number;
  /** Channels that had a password: whether a new one was (or will be) set. */
  password?: 'set' | 'none';
  /** Channels: the snapshot's default-channel flag is not carried over (it would move the server's default channel). */
  defaultDropped?: true;
}

export interface SnapshotRestoreResult {
  dryRun?: true;
  outcomes: SnapshotRestoreOutcome[];
  /** One line per permission or field that was (or would be) set back. */
  resets?: SnapshotResetOutcome[];
  /** The before-bulk backup taken first (absent in a preview or with skipBackup). */
  backup?: string;
}
