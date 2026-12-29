// Moderation (issue #703): a file per client (its unique ID) and virtual server with warnings, notes and a history,
// and cases that hold them together.

import type { UserAvatarRef } from './auth.js';
import { formatNoticeDate, isValidTimeZone, TEMP_GROUP_MAX_DURATION_MS, TEMP_GROUP_MIN_DURATION_MS, type TemporaryGroupEntry } from './temporary-groups.js';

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
  rulesMax: 10,
  ruleWarningsMax: 50,
  ruleDaysMax: 3650,
  noticeTextMax: 1000,
  /** Measured on TeamSpeak 6.0.0-beta15: a longer reason is taken, but the kicked client gets no more than this to see. */
  kickReasonMax: 80,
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
  /** Takes TeamSpeak's complaints in as cases, and deletes them there once the case is done. */
  complaints: boolean;
  /** What to suggest after several warnings. */
  rules: ModerationRule[];
  notice: ModerationNoticeSettings;
}

/** What a rule suggests. Nothing runs by itself: a moderator carries it out or dismisses it. */
export const MODERATION_RULE_ACTIONS = ['kick', 'group', 'ban'] as const;
export type ModerationRuleAction = (typeof MODERATION_RULE_ACTIONS)[number];

/** "`warnings` active warnings from the last `days` days": suggest `action`. */
export interface ModerationRule {
  warnings: number;
  days: number;
  action: ModerationRuleAction;
  /** ban: 0 = permanent; group: how long; kick: 0. */
  durationMs: number;
  /** group: one of the punishment groups; otherwise null. */
  sgid: number | null;
}

export type ModerationNoticeLanguage = 'de' | 'en';
export interface ModerationNoticeTexts {
  /** For a warning that expires, and for one that counts until it is lifted. */
  expiring: string;
  permanent: string;
}
/** What a client who is warned gets to read. */
export interface ModerationNoticeSettings {
  /** null: the default text, German for whoever warns in a German interface, otherwise English. */
  texts: ModerationNoticeTexts | null;
  /** IANA zone {expires} is written in. */
  timeZone: string;
}

export const MODERATION_NOTICE_TEXTS: Record<ModerationNoticeLanguage, ModerationNoticeTexts> = {
  de: {
    expiring: 'Hallo {client}, du wurdest verwarnt: "{reason}". Die Verwarnung gilt bis {expires}.',
    permanent: 'Hallo {client}, du wurdest verwarnt: "{reason}". Die Verwarnung läuft nicht ab.',
  },
  en: {
    expiring: 'Hello {client}, you have been warned: "{reason}". The warning counts until {expires}.',
    permanent: 'Hello {client}, you have been warned: "{reason}". The warning does not expire.',
  },
};
export const MODERATION_NOTICE_PLACEHOLDERS = ['client', 'reason', 'expires'] as const;

export function renderWarningNotice(s: ModerationNoticeSettings, language: ModerationNoticeLanguage, v: { client: string; reason: string; expiresAt: number | null }): string {
  const text = (s.texts ?? MODERATION_NOTICE_TEXTS[language])[v.expiresAt === null ? 'permanent' : 'expiring'];
  const values = { client: v.client, reason: v.reason, expires: v.expiresAt === null ? '' : formatNoticeDate(v.expiresAt, s.timeZone) };
  return text.replace(/\{(client|reason|expires)\}/g, (_m, key: keyof typeof values) => values[key]);
}

export const MODERATION_SETTINGS_DEFAULTS: ModerationSettings = { punishmentGroupIds: [], complaints: true, rules: [], notice: { texts: null, timeZone: 'UTC' } };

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
  if (typeof s.complaints !== 'boolean') return 'complaints must be true or false';
  if (!Array.isArray(s.rules) || s.rules.length > MODERATION_LIMITS.rulesMax) return `rules must be a list of at most ${MODERATION_LIMITS.rulesMax}`;
  for (const rule of s.rules) {
    const problem = moderationRuleProblem(rule, ids);
    if (problem) return problem;
  }
  return noticeProblem(s.notice);
}

const whole = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

export function moderationRuleProblem(r: ModerationRule, punishmentGroupIds: number[]): string | null {
  const L = MODERATION_LIMITS;
  if (!r || !(MODERATION_RULE_ACTIONS as readonly unknown[]).includes(r.action)) return `A rule suggests one of: ${MODERATION_RULE_ACTIONS.join(', ')}`;
  if (!whole(r.warnings, 1, L.ruleWarningsMax)) return `A rule needs 1 to ${L.ruleWarningsMax} warnings`;
  if (!whole(r.days, 1, L.ruleDaysMax)) return `A rule looks at 1 to ${L.ruleDaysMax} days`;
  // Whole seconds: that is what TeamSpeak counts a ban in.
  const timed = whole(r.durationMs, TEMP_GROUP_MIN_DURATION_MS, TEMP_GROUP_MAX_DURATION_MS) && r.durationMs % 1000 === 0;
  if (r.action === 'kick' ? r.durationMs !== 0 : !timed && !(r.action === 'ban' && r.durationMs === 0)) return 'A ban or group in a rule lasts between one minute and five years; only a ban can be permanent (0)';
  if (r.action === 'group' ? !punishmentGroupIds.includes(r.sgid!) : r.sgid !== null) return 'A rule can only give one of the punishment groups';
  return null;
}

function noticeProblem(n: ModerationNoticeSettings): string | null {
  if (!n || !isValidTimeZone(n.timeZone)) return 'Unknown time zone';
  if (n.texts === null) return null;
  for (const key of ['expiring', 'permanent'] as const) {
    const text = n.texts?.[key];
    if (typeof text !== 'string' || !text.trim() || text.length > MODERATION_LIMITS.noticeTextMax) return `The notice texts must have 1 to ${MODERATION_LIMITS.noticeTextMax} characters`;
  }
  return null;
}

/** A rule that fits a client right now. */
export interface ModerationSuggestion {
  /** Names exactly this suggestion: carrying it out is refused when another one holds by then. */
  key: string;
  rule: ModerationRule;
  /** The warnings that count, the newest first. */
  warningIds: number[];
}

const SEVERITY: Record<ModerationRuleAction, number> = { kick: 0, group: 1, ban: 2 };
/** Stricter first: a ban before a group before a kick, then the longer one (0 = permanent). */
const byStrictness = (a: ModerationRule, b: ModerationRule) =>
  SEVERITY[b.action] - SEVERITY[a.action] || (b.durationMs || Infinity) - (a.durationMs || Infinity) || b.warnings - a.warnings;

/**
 * The strictest rule the client's active warnings fit, or null. `handledUpTo` is the newest warning of the last
 * suggestion that was carried out or dismissed: only a newer one brings a suggestion back.
 */
export function moderationSuggestion(
  rules: ModerationRule[], warnings: Array<Pick<ModerationWarningEntry, 'id'> & { createdAt: string | Date; expiresAt: string | Date | null; liftedAt: string | Date | null }>, handledUpTo: number, now = Date.now(),
): ModerationSuggestion | null {
  const active = warnings.filter((w) => isWarningActive(w, now)).sort((a, b) => b.id - a.id);
  for (const rule of [...rules].sort(byStrictness)) {
    const counting = active.filter((w) => new Date(w.createdAt).getTime() > now - rule.days * 86_400_000).map((w) => w.id);
    if (counting.length < rule.warnings || counting[0] <= handledUpTo) continue;
    return { key: [counting.join('.'), rule.action, rule.durationMs, rule.sgid ?? ''].join('|'), rule, warningIds: counting };
  }
  return null;
}

/** A suggestion somebody dismissed, a punishment group given because of one, or anything TeamSpeak did not confirm; a kick or ban stands in the history with its reason anyway. */
export interface ModerationDecisionEntry {
  id: number;
  /** unconfirmed: TeamSpeak's answer got lost, so nobody knows whether it was carried out. */
  outcome: 'applied' | 'dismissed' | 'unconfirmed';
  rule: ModerationRule;
  reason: string;
  createdAt: string;
  createdBy: string;
  userAvatar?: UserAvatarRef;
}

/** How the client heard about a warning. */
export interface ModerationWarningNotice {
  /** ISO 8601. */
  at: string;
  /** When the private message arrived, if it had to wait for the client. */
  messageAt?: string;
  /** The ways it went out; empty when nothing could be sent. */
  sent: Array<'message' | 'offline'>;
  /** The private message follows when the client is online again. */
  waiting?: boolean;
  /** Why a way failed (TeamSpeak's words). */
  error?: string;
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
  /** null: the client was not to be told. */
  notice: ModerationWarningNotice | null;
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

/** Reports one identity may send through the self-service portal (#706) in 24 hours. */
export const PORTAL_REPORTS_PER_DAY = 5;

/** GET /portal/reports */
export interface PortalReportsView {
  /** Who is online and can be reported. */
  people: Array<{ uid: string; nickname: string }>;
  /** The own reports, newest first. */
  reports: Array<{ id: number; targetName: string; text: string; reportedAt: string; done: boolean }>;
  /** How many more are possible right now. */
  left: number;
}

/** GET /portal/warnings: the own ones, newest first. */
export type PortalWarningEntry = Pick<ModerationWarningEntry, 'id' | 'reason' | 'createdAt' | 'expiresAt' | 'liftedAt'>;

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
  /** Why TeamSpeak's complaints cannot be taken in right now, in its words. */
  complaintsError?: string;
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
  suggestion: ModerationSuggestion | null;
  decisions: ModerationDecisionEntry[];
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
