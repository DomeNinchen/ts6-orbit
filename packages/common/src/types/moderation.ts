// Moderation (issue #703): a file per client (its unique ID) and virtual server with warnings, notes and a history,
// and cases that hold them together.

import type { UserAvatarRef } from './auth.js';
import type { TemporaryGroupEntry } from './temporary-groups.js';

export type ModerationCaseStatus = 'open' | 'done';
/** Where a case came from: opened by hand, a TeamSpeak complaint, or a report through the self-service portal. */
export type ModerationCaseSource = 'manual' | 'complaint' | 'portal';
export type ModerationReportSource = Exclude<ModerationCaseSource, 'manual'>;

/** What the history records. channel-kick: out of the channel only. */
export type ModerationActionKind = 'kick' | 'channel-kick' | 'ban' | 'move';
/** What carried an action out. */
export type ModerationActionSource = 'web' | 'telegram' | 'flow' | 'raid';

export const MODERATION_LIMITS = {
  titleMax: 200,
  reasonMax: 500,
  closingNoteMax: 2000,
  noteMax: 4000,
  reportMax: 2000,
  punishmentGroupsMax: 20,
} as const;

/** The longest a warning can count before it expires by itself (without an expiry it counts until it is lifted). */
export const MODERATION_WARNING_MAX_MS = 10 * 365 * 24 * 60 * 60 * 1000;

/** How long the history keeps kicks, bans and moves that belong to no case. */
export const MODERATION_RETENTION_MIN_DAYS = 1;
export const MODERATION_RETENTION_MAX_DAYS = 3650;
export const MODERATION_RETENTION_DEFAULT_DAYS = 365;

/** Per virtual server; set by an admin. */
export interface ModerationSettings {
  /** Server groups that may be given for a time from a case with `moderation.manage` alone. */
  punishmentGroupIds: number[];
}

export const MODERATION_SETTINGS_DEFAULTS: ModerationSettings = { punishmentGroupIds: [] };

/** GET …/moderation/settings. `groups`: the server groups to choose from, null while TeamSpeak cannot be asked. */
export interface ModerationSettingsView {
  settings: ModerationSettings;
  /** blocked: the default group and protected groups cannot be a punishment. */
  groups: Array<ModerationPunishmentGroup & { blocked: 'default' | 'protected' | null }> | null;
}

/** Why these settings cannot be saved, or null. */
export function moderationSettingsProblem(s: ModerationSettings): string | null {
  const ids = s.punishmentGroupIds;
  if (!Array.isArray(ids) || ids.some((id) => !Number.isInteger(id) || id <= 0)) return 'punishmentGroupIds must be a list of server group ids';
  if (new Set(ids).size !== ids.length) return 'punishmentGroupIds names a group twice';
  if (ids.length > MODERATION_LIMITS.punishmentGroupsMax) return `At most ${MODERATION_LIMITS.punishmentGroupsMax} punishment groups`;
  return null;
}

/** A warning counts until it is lifted or has expired. */
export function isWarningActive(w: { expiresAt: string | Date | null; liftedAt: string | Date | null }, now = Date.now()): boolean {
  return !w.liftedAt && (!w.expiresAt || new Date(w.expiresAt).getTime() > now);
}

/** All times are ISO 8601, UTC. `userAvatar` is always that of the manager's user the entry names, never the client's. */
export interface ModerationWarningEntry {
  id: number;
  caseId: number;
  reason: string;
  createdAt: string;
  createdBy: string;
  expiresAt: string | null;
  liftedAt: string | null;
  liftedBy: string | null;
  liftReason: string | null;
  userAvatar?: UserAvatarRef;
}

export interface ModerationNoteEntry {
  id: number;
  /** null: on the client's file, not on one of its cases. */
  caseId: number | null;
  text: string;
  createdAt: string;
  createdBy: string;
  userAvatar?: UserAvatarRef;
}

export interface ModerationReportEntry {
  id: number;
  source: ModerationReportSource;
  reporterUid: string | null;
  reporterName: string;
  text: string;
  reportedAt: string;
}

export interface ModerationActionEntry {
  id: number;
  caseId: number | null;
  kind: ModerationActionKind;
  source: ModerationActionSource;
  /** A user, or a bot flow's name; '' for raid protection. */
  actor: string;
  createdAt: string;
  clientNickname: string;
  reason: string | null;
  /** move: the channel the client was moved to. */
  channelId: number | null;
  /** ban: seconds, 0 = permanent. */
  durationSeconds: number | null;
  /** ban: when it was taken back through the manager, and by whom. */
  liftedAt: string | null;
  liftedBy: string | null;
  userAvatar?: UserAvatarRef;
}

export interface ModerationCaseSummary {
  id: number;
  clientUid: string;
  /** When the case was opened; the client may have renamed since. */
  clientNickname: string;
  title: string;
  source: ModerationCaseSource;
  status: ModerationCaseStatus;
  assigneeUserId: number | null;
  assignee: string | null;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  closedAt: string | null;
  closedBy: string | null;
  closingNote: string | null;
  counts: { reports: number; warnings: number; notes: number };
  /** The assignee's. */
  userAvatar?: UserAvatarRef;
}

/** GET …/moderation/cases. `total` counts every match, `items` holds the newest ones up to the page's limit. */
export interface ModerationCaseList {
  items: ModerationCaseSummary[];
  total: number;
}

export interface ModerationCaseDetail extends ModerationCaseSummary {
  reports: ModerationReportEntry[];
  warnings: ModerationWarningEntry[];
  notes: ModerationNoteEntry[];
  actions: ModerationActionEntry[];
  punishments: TemporaryGroupEntry[];
}

/** The client as TeamSpeak knows it now. */
export interface ModerationClientProfile {
  cldbid: number;
  nickname: string;
  lastConnected: string | null;
  online: boolean;
}

/** GET …/moderation/file?uid= - everything the manager holds about one client on this virtual server. */
export interface ModerationFile {
  uid: string;
  profile: ModerationClientProfile | null;
  /** Why `profile` is null: TeamSpeak knows no such client (any more), or could not be asked. */
  profileMissing?: 'unknown' | 'unreachable';
  /** The last name the manager recorded, for a client TeamSpeak cannot name; '' without a record. */
  lastKnownNickname: string;
  /** In a protected server group: only an admin can warn the client or give it a punishment group. */
  protected: boolean;
  cases: ModerationCaseSummary[];
  warnings: ModerationWarningEntry[];
  /** Every note, those on the cases included. */
  notes: ModerationNoteEntry[];
  /** Newest first: the last few hundred kicks and bans, and moves with a limit of their own, or they would push the bans out. */
  actions: ModerationActionEntry[];
  /** How many there are of each. */
  kicksAndBansTotal: number;
  movesTotal: number;
  temporaryGroups: TemporaryGroupEntry[];
}

export interface ModerationAssignee {
  id: number;
  username: string;
  displayName: string;
  userAvatar?: UserAvatarRef;
}

export interface ModerationPunishmentGroup {
  sgid: number;
  name: string;
}

/** GET …/moderation/clients?q= - a client the manager holds a record about, online or not. */
export interface ModerationKnownClient {
  uid: string;
  nickname: string;
  /** Its newest record. */
  lastAt: string;
}
