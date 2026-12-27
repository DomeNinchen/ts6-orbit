// Comparing a TeamSpeak snapshot with the live virtual server: its settings, groups, channels, their
// permissions and members, and the permissions of single clients. Read-only; a secret in the snapshot
// (keys, password hashes) only ever reaches this shape as "it changed", never with a value.

/** What can be brought back or set back from a snapshot. */
export type SnapshotObjectKind = 'serverGroup' | 'channelGroup' | 'channel';
/** Everything compared: server = the settings (one object), client = its own permissions, channelClient = those in one channel. */
export type SnapshotCompareKind = 'server' | SnapshotObjectKind | 'client' | 'channelClient';

export interface SnapshotPermValue {
  value: number;
  negated: boolean;
  skip: boolean;
}

/** One field; null = not set on that side. Channel parent/position and default groups are names, not ids. */
export interface SnapshotFieldChange {
  field: string;
  before: string | null;
  after: string | null;
  /** A key, a hash, or a setting this version does not know: it differs, the values are kept back. */
  hidden?: true;
}

export interface SnapshotPermChange {
  /** The permission's name (permsid), e.g. i_client_talk_power. */
  perm: string;
  before: SnapshotPermValue | null;
  after: SnapshotPermValue | null;
}

/** A client of the server's database. uid is null for permissions whose client the snapshot no longer lists. */
export interface SnapshotClientRef {
  cldbid: number;
  uid: string | null;
  name: string;
}

/** A client in a server group, or its channel group in a channel; before/after = the group's name there, null = none. */
export interface SnapshotMemberChange {
  client: SnapshotClientRef;
  before: string | null;
  after: string | null;
  /** Only this side's client database knows the client: it did not join or leave, it is new or was deleted. */
  onlyIn?: 'before' | 'after';
}

/** before = the request's `source`, after = its `against` (the live server by default). */
export interface SnapshotObjectDiff {
  kind: SnapshotCompareKind;
  /** The group, channel (channelClient too) or client database id; 0 for the server. */
  id: number;
  /** Matched by name: its id on the "before" side, where that is another one. */
  idBefore?: number;
  /** Matched by name, a channel's is its whole path ("Games / Round 1"). */
  name: string;
  /**
   * added = only on the "after" side, removed = only on the "before" side. For client permissions
   * that is the client, matched by its UID: one the other side does not know cannot be compared.
   */
  status: 'added' | 'removed' | 'changed';
  fields: SnapshotFieldChange[];
  perms: SnapshotPermChange[];
  /** Server group: its members. Channel: who holds a channel group there. */
  members: SnapshotMemberChange[];
  /** Kinds client and channelClient. */
  client?: SnapshotClientRef;
}

export interface SnapshotCompareCounts {
  added: number;
  removed: number;
  changed: number;
  unchanged: number;
}

export interface SnapshotCompareResult {
  /** The snapshot format version both sides were read in. */
  formatVersion: string;
  /**
   * How groups and channels were matched. Ids mean something on one virtual server only, so two servers
   * are compared by group name and channel path; keys, hashes and settings this version does not know
   * always differ there and are left out.
   */
  matchedBy: 'id' | 'name';
  objects: SnapshotObjectDiff[];
  counts: Record<SnapshotCompareKind, SnapshotCompareCounts>;
  /**
   * Set when only one side holds channel group memberships (older TeamSpeak versions leave them out of
   * a snapshot): they are then not compared, since each would look deleted.
   */
  channelGroupMembersOnlyIn?: { side: 'before' | 'after'; count: number };
}

/**
 * One side of a comparison: a snapshot file the admin picked, a backup holding one of this virtual
 * server, the server as it is now (a fresh snapshot, never stored), or another virtual server as it is now.
 */
export type SnapshotCompareSource =
  | { type: 'file'; snapshot: { version: string | number; data: string } }
  | { type: 'backup'; kind: string; name: string }
  | { type: 'live' }
  | { type: 'server'; configId: number; sid: number };

/** POST body: `source` is the "before" side, `against` the "after" side (the live server when left out). */
export interface SnapshotCompareRequest {
  /** Match by name although both sides have the same unique id: they are known to be two servers (one is a copy). */
  byName?: boolean;
  source: SnapshotCompareSource;
  against?: SnapshotCompareSource;
}

/** A backup that can be compared with this virtual server. */
export interface SnapshotBackupSource {
  kind: string;
  name: string;
  createdAt: string;
}
