// The migration assistant (#702): all groups and channels of another server's snapshot onto this one,
// created with normal commands like a restore, so what is here already is never changed.
import type { SnapshotCompareSource, SnapshotObjectKind } from './snapshot-compare.js';
import type { SnapshotRestoreChannelChoice, SnapshotRestoreGroupChoice, SnapshotRestoreResult } from './snapshot-restore.js';

export interface SnapshotMigrateChannelChoice extends SnapshotRestoreChannelChoice {
  /** A channel that had a password comes over deliberately without one. */
  noPassword?: boolean;
}

/** POST …/snapshot/migrate on the target. Everything comes over; only what needs a decision is named. */
export interface SnapshotMigrateRequest {
  /** A snapshot file, or another virtual server as it is now. */
  source: SnapshotCompareSource;
  /** Groups whose name is taken here and that are to be created under another one. */
  groups?: SnapshotRestoreGroupChoice[];
  /** The same for channels, and for each one that had a password a new one or `noPassword`. */
  channels?: SnapshotMigrateChannelChoice[];
  /** Preview only: nothing is created and no backup is taken. */
  dryRun?: boolean;
  skipBackup?: boolean;
}

/** What the target's connection may not do, or what cannot come along. */
export interface SnapshotMigrateCheck {
  /** Rights the connection lacks on the target for what is to be created; `need` is 1 for a yes/no right. */
  /** The login may not look up its own rights: what is missing only shows in the result. */
  rightsUnknown?: true;
  missingRights: Array<{ perm: string; need: number; has: number }>;
  /** Permissions of the new groups and channels that the login may not give to anybody. */
  cannotGive: string[];
  leftOut: {
    /** Members of the server groups that are to be created or are here already. */
    members: number;
    /** Who holds another channel group in a channel. */
    channelMembers: number;
    /** Clients with permissions of their own, on the whole server or in a channel. */
    clientPermissions: number;
    /** Different pictures the new groups and channels point to: the permission comes along, the picture does not. */
    icons: number;
  };
}

/** Outcomes as in a restore: `name-taken` = it is here already and stays as it is. */
export interface SnapshotMigrateResult extends SnapshotRestoreResult {
  /** The name of the virtual server it comes from. */
  sourceName: string;
  /** In a preview. */
  check?: SnapshotMigrateCheck;
}

/** A stored assignment: which id a restored or migrated group or channel got on this virtual server. */
export interface RestoredIdEntry {
  id: number;
  kind: SnapshotObjectKind;
  oldId: number;
  newId: number;
  name: string;
  /** It came from another server's snapshot; its name, as far as that was stored. */
  fromOtherServer: boolean;
  sourceName: string;
  createdBy: string;
  /** ISO 8601. */
  createdAt: string;
  /** Whether the object is on the server now. */
  exists: boolean;
}
