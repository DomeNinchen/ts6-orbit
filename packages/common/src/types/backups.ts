// Shapes exchanged between the backend's backup routes and the Backups page (R7).

import type { UserAvatarRef } from './auth.js';

/**
 * Where a backup came from. `manual` and `scheduled` are written by the Backups page,
 * `uploaded` was uploaded there, `before-restore` is the state the start saved before it
 * restored a backup, `before-bulk` was taken right before a deletion a TeamSpeak snapshot can
 * bring back (groups, channels, client profiles; see bulk-backup.ts), with a snapshot of that
 * virtual server (all in data/backups/managed/); `before-update` is the copy the container
 * takes on its own before it applies a pending migration (data/backups/, see db-backup.ts).
 * `external` is a copy in the target directory outside the volume whose original is no longer
 * in the volume (a lost volume, say); while both exist the volume's entry says `external: true`.
 */
export const BACKUP_KINDS = ['manual', 'scheduled', 'uploaded', 'before-restore', 'before-bulk', 'before-update', 'external'] as const;
export type BackupKind = (typeof BACKUP_KINDS)[number];

/** Written next to every backup as `<name>.json`. */
export interface BackupManifest {
  format: 1;
  /** ISO 8601. */
  createdAt: string;
  kind: Exclude<BackupKind, 'before-update'>;
  /** The backend that wrote it. */
  backendVersion: string;
  /** Migrations applied to the copy, oldest first: what decides whether this backend can take it. */
  migrations: string[];
  /** Of the .db file. */
  sha256: string;
  size: number;
  /** `PRAGMA integrity_check` of the copy right after it was written. */
  integrity: 'ok';
  createdBy: string | null;
  /** TeamSpeak snapshots taken with it (when switched on), in the folder `<name>.teamspeak/`. */
  tsSnapshots?: BackupTsSnapshot[];
}

/** One virtual server's snapshot in a backup: `file` in the Miscellaneous page's format, or why there is none. */
export interface BackupTsSnapshot {
  configId: number;
  /** The connection's name. */
  server: string;
  sid: number;
  virtualServer: string;
  file: string | null;
  error: string | null;
}

export interface BackupEntry {
  kind: BackupKind;
  /** File name of the .db, unique within its kind. */
  name: string;
  size: number;
  /** ISO 8601. */
  createdAt: string;
  /** Who wrote it; for a before-update copy, the version that was about to start. */
  backendVersion: string | null;
  migrationCount: number | null;
  createdBy: string | null;
  userAvatar?: UserAvatarRef;
  /** TeamSpeak snapshots in it; null when none were taken. */
  tsSnapshots: number | null;
  /** The virtual servers those snapshots are of (managed backups only), for comparing one. */
  tsSnapshotTargets?: Array<{ configId: number; sid: number; server: string; virtualServer: string }>;
  /** A copy of it is in the target directory. */
  external: boolean;
}

export interface BackupSettings {
  scheduleEnabled: boolean;
  /** 24h "HH:MM", server time. */
  time: string;
  /** 0 = Sunday .. 6 = Saturday. */
  days: number[];
  /** Scheduled backups kept; manual ones stay until deleted. */
  keep: number;
  /** Scheduled backups older than this are deleted too; null = by count only. */
  maxAgeDays: number | null;
  /** Largest backup that may be uploaded, in MiB. */
  maxUploadMb: number;
  /** Take a snapshot of every reachable virtual server with each backup. */
  includeTsSnapshots: boolean;
  /** A directory outside the volume (a path inside the container) every backup is copied to as one ZIP; null = none. */
  targetDir: string | null;
  /** Deleting at least this many client profiles at once takes a `before-bulk` backup first (groups and channels always). */
  bulkBackupThreshold: number;
}

export interface BackupLastRun {
  /** ISO 8601. */
  at: string;
  kind: 'manual' | 'scheduled' | 'before-bulk';
  ok: boolean;
  name: string | null;
  error: string | null;
  /** The backup was written, but its copy to the target directory failed. */
  externalError?: string | null;
}

export interface BackupOverview {
  backups: BackupEntry[];
  settings: BackupSettings;
  lastRun: BackupLastRun | null;
  /** Bytes free where the backups are written. */
  freeBytes: number | null;
  /** The live database including its write-ahead log. */
  databaseBytes: number;
  /** The backend's clock the schedule runs on, e.g. "17:39 (UTC)" - a container is often not in the admin's time zone. */
  serverTime: string;
  bounds: { keepMin: number; keepMax: number; maxAgeMin: number; maxAgeMax: number; uploadMbMin: number; uploadMbMax: number; bulkThresholdMin: number; bulkThresholdMax: number };
  /** A restore marked for the next start, not applied yet. */
  pendingRestore: { kind: BackupKind; name: string; requestedBy: string; requestedAt: string; userAvatar?: UserAvatarRef } | null;
  /** How the last restore ended. */
  lastRestore: BackupRestoreResult | null;
  /** Whether a passphrase is set: copies in the target directory and downloads are then encrypted. */
  passphraseSet: boolean;
  /** The target directory as the backend sees it right now; null when none is set. */
  target: { ok: boolean; error: string | null; freeBytes: number | null } | null;
  /** How to open an encrypted file without the app. */
  decryptCommand: string;
}

export interface BackupRestoreResult {
  /** ISO 8601. */
  at: string;
  ok: boolean;
  /** The backup, null when it no longer exists. */
  kind: BackupKind | null;
  name: string;
  requestedBy: string;
  userAvatar?: UserAvatarRef;
  /** The copy of the state before the restore, kind `before-restore`. */
  beforeRestore: string | null;
  /** The restore ran but the migrations after it failed, and the state before was put back. */
  rolledBack: boolean;
  error: string | null;
}

/** Which deletion a backup step belongs to; each is opened with the permission of its action. */
export const BULK_BACKUP_SCOPES = ['groups', 'channels', 'profiles'] as const;
export type BulkBackupScope = (typeof BULK_BACKUP_SCOPES)[number];

/** What a deletion dialog shows about backups (GET /servers/:configId/vs/:sid/bulk-backup/:scope). */
export interface BulkBackupStatus {
  /** Profiles deleted at once from which the backup is automatic. */
  threshold: number;
  /** The newest backup that holds a snapshot of this virtual server, if any. */
  last: { kind: BackupKind; name: string; createdAt: string } | null;
}

/** Result of "test backup": the same checks a restore will run, on a throwaway copy. */
export interface BackupCheckResult {
  /** Overall: can this backend take it? */
  ok: boolean;
  integrity: { ok: boolean; message: string };
  /** null when the backup has no manifest (a before-update copy). */
  checksum: { ok: boolean } | null;
  migrations: {
    /** `ok`: same set; `older`: this backend would migrate it forward; `newer`: written by a newer backend, refused; `no-history`: from before versioned migrations. */
    state: 'ok' | 'older' | 'newer' | 'no-history';
    /** Migrations this backend would still apply to it. */
    pending: string[];
    /** Migrations it has that this backend does not know. */
    unknown: string[];
  };
  /** Encrypted fields sampled with the running key. */
  key: { checked: number; failed: number; failedFields: string[] };
}
