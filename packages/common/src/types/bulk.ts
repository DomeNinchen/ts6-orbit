// The answer every bulk action gives (R9): one line per target, so a partial failure says
// exactly which targets went through and why the others did not.

/** The most targets one bulk request may name. */
export const BULK_MAX = 500;

/**
 * Why a target was left out without being run: the manager's own checks (protected, not-connected,
 * already-there) or a skip TeamSpeak reports for the client database (online = connected profile,
 * no-value = nothing to ban by), or a target that does not exist (not-found: an icon not in the pool, an unknown profile).
 * changed: only when a bulk action is taken back - the target is no longer how that action left it.
 * server-stopped: a message to a virtual server that is not running.
 * not-in-snapshot: saving in the template library; TeamSpeak keeps query groups, templates of groups and temporary channels out of its snapshot.
 * The second line: bringing objects back from a snapshot and switching places to their new id
 * (SnapshotRestoreOutcome, SnapshotSwitchOutcome).
 */
export const BULK_SKIP_REASONS = [
  'protected', 'not-connected', 'already-there', 'online', 'no-value', 'not-found', 'changed', 'server-stopped', 'not-in-snapshot',
  'name-taken', 'still-exists', 'already-restored', 'ambiguous', 'invalid-name', 'parent-missing', 'password-undecided', 'no-new-id', 'gone', 'taken', 'several-servers', 'by-hand', 'not-allowed',
] as const;
export type BulkSkipReason = (typeof BULK_SKIP_REASONS)[number];

export interface BulkOutcome {
  id: number;
  /** Nickname, icon id, group name ... - what the page shows for the target. */
  name: string;
  status: 'ok' | 'skipped' | 'failed';
  /** skipped: the manager's own reason. */
  reason?: BulkSkipReason;
  /** failed: TeamSpeak's error text. */
  message?: string;
}

/** The bulk actions that can be taken back for 24 hours (R9 stage 4). */
export type BulkUndoAction = 'move' | 'ban' | 'describe' | 'clientdb-ban';

/** Part of the answer of such an action, when there is something to take back. */
export interface BulkUndoOffer {
  undoId?: number;
  /** ISO 8601. */
  undoExpiresAt?: string;
}

/** One of the caller's own bulk actions of the last 24 hours. Times are ISO 8601. */
export interface BulkUndoEntry {
  id: number;
  action: BulkUndoAction;
  createdAt: string;
  expiresAt: string;
  /** The names of the targets it can take back. */
  targets: string[];
  undoneAt: string | null;
  undoneBy: string | null;
}

export interface BulkResult extends BulkUndoOffer {
  outcomes: BulkOutcome[];
  /** A preview (the request asked for dryRun): nothing ran, and 'ok' means "would run". */
  dryRun?: true;
}
