// Rank system (roadmap #38/#39): per virtual server the manager counts each client's ACTIVE time on
// the server (one client list per tick, no clientinfo per client), weights it by server group and gives
// the server group of the highest tier reached. Off until an admin switches it on. The flow node
// rankCheck stays as it was for existing flows; their times can be taken over once.

import type { UserAvatarRef } from './auth.js';

/** A tier: from `hours` of (weighted) active time on, the client gets server group `groupId`. */
export interface RankTier {
  hours: number;
  groupId: number;
}

/** Members of `groupId` collect time `factor` times as fast (the highest factor among the client's groups counts). */
export interface RankMultiplier {
  groupId: number;
  factor: number;
}

/** Per virtual server; stored as JSON. */
export interface RankSettings {
  /** How often the client list is read, in seconds. */
  intervalSec: number;
  /** A client idle (no speaking, no chat, no status change) for at least this many minutes does not count; 0 = off. */
  idleLimitMin: number;
  /** Count clients whose microphone or speakers are muted. */
  countMuted: boolean;
  /** Count clients marked away. */
  countAway: boolean;
  /** Members of these groups never count and are never given a tier group. */
  excludeGroupIds: number[];
  /** Ascending by hours once saved. */
  tiers: RankTier[];
  multipliers: RankMultiplier[];
  /** On reaching a tier, the groups of the LOWER tiers are taken away (one tier group at a time). */
  removeLowerTiers: boolean;
  /** After this many days without active time a client drops one tier; 0 = off. */
  decayDays: number;

  // ---- bonus rules (stage 3) ----
  /** Active time in these channels counts this many times as fast (0 = not at all); multiplied with the group factor. */
  channelMultipliers: RankChannelMultiplier[];
  /** Once per day (the manager's time zone), the first time a client is seen active: this many hours; 0 = off. */
  dailyBonusHours: number;
  /** Every this many days in a row with active time: streakBonusHours; 0 = off. */
  streakDays: number;
  streakBonusHours: number;
  /** At most this many bonus hours per client and day (daily, streak and flow bonuses together); 0 = no limit. */
  bonusCapHours: number;
}

/** Active time in channel `channelId` counts `factor` times as fast (0..10). */
export interface RankChannelMultiplier {
  channelId: number;
  factor: number;
}

export const RANK_DEFAULTS: RankSettings = {
  intervalSec: 60,
  idleLimitMin: 30,
  countMuted: false,
  countAway: false,
  excludeGroupIds: [],
  tiers: [],
  multipliers: [],
  removeLowerTiers: true,
  decayDays: 0,
  channelMultipliers: [],
  dailyBonusHours: 0,
  streakDays: 0,
  streakBonusHours: 0,
  bonusCapHours: 24,
};

export const RANK_LIMITS = {
  intervalSec: [30, 3600],
  idleLimitMin: [0, 1440],
  decayDays: [0, 3650],
  tiersMax: 50,
  hours: [0, 1_000_000],
  factor: [0.1, 10],
  groupsMax: 100,
  channelFactor: [0, 10],
  bonusHours: [0, 1000],
  streakDays: [0, 365],
  bonusCapHours: [0, 1000],
} as const;

const intIn = (v: unknown, [min, max]: readonly [number, number]) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const numIn = (v: unknown, [min, max]: readonly [number, number]) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const isGroupId = (v: unknown) => intIn(v, [1, 2 ** 31 - 1]);

/** What is wrong with the settings, as a short English sentence; null when they can be saved. Server groups are checked against TeamSpeak separately. */
export function rankSettingsProblem(s: RankSettings): string | null {
  if (!s || typeof s !== 'object') return 'settings missing';
  if (!intIn(s.intervalSec, RANK_LIMITS.intervalSec)) return `intervalSec must be ${RANK_LIMITS.intervalSec[0]}-${RANK_LIMITS.intervalSec[1]}`;
  if (!intIn(s.idleLimitMin, RANK_LIMITS.idleLimitMin)) return `idleLimitMin must be ${RANK_LIMITS.idleLimitMin[0]}-${RANK_LIMITS.idleLimitMin[1]}`;
  if (!intIn(s.decayDays, RANK_LIMITS.decayDays)) return `decayDays must be ${RANK_LIMITS.decayDays[0]}-${RANK_LIMITS.decayDays[1]}`;
  for (const k of ['countMuted', 'countAway', 'removeLowerTiers'] as const) if (typeof s[k] !== 'boolean') return `${k} must be true or false`;
  if (!Array.isArray(s.excludeGroupIds) || s.excludeGroupIds.length > RANK_LIMITS.groupsMax || !s.excludeGroupIds.every(isGroupId)) return 'excludeGroupIds: list of group ids';
  if (!Array.isArray(s.tiers) || s.tiers.length > RANK_LIMITS.tiersMax) return `tiers: at most ${RANK_LIMITS.tiersMax}`;
  for (const t of s.tiers) {
    if (!t || !numIn(t.hours, RANK_LIMITS.hours) || !isGroupId(t.groupId)) return 'tiers: each needs hours (0 or more) and a group id';
  }
  if (new Set(s.tiers.map((t) => t.hours)).size !== s.tiers.length) return 'tiers: two tiers with the same hours';
  if (new Set(s.tiers.map((t) => t.groupId)).size !== s.tiers.length) return 'tiers: a group is used for two tiers';
  if (s.tiers.some((t) => s.excludeGroupIds.includes(t.groupId))) return 'tiers: a tier group is also excluded';
  if (!Array.isArray(s.multipliers) || s.multipliers.length > RANK_LIMITS.groupsMax) return 'multipliers: list';
  for (const m of s.multipliers) {
    if (!m || !isGroupId(m.groupId) || !numIn(m.factor, RANK_LIMITS.factor)) return `multipliers: each needs a group id and a factor ${RANK_LIMITS.factor[0]}-${RANK_LIMITS.factor[1]}`;
  }
  if (new Set(s.multipliers.map((m) => m.groupId)).size !== s.multipliers.length) return 'multipliers: a group is listed twice';
  if (s.multipliers.some((m) => s.tiers.some((t) => t.groupId === m.groupId))) return 'multipliers: a tier group cannot have a factor';
  if (!Array.isArray(s.channelMultipliers) || s.channelMultipliers.length > RANK_LIMITS.groupsMax) return 'channelMultipliers: list';
  for (const m of s.channelMultipliers) {
    if (!m || !isGroupId(m.channelId) || !numIn(m.factor, RANK_LIMITS.channelFactor)) return `channelMultipliers: each needs a channel id and a factor ${RANK_LIMITS.channelFactor[0]}-${RANK_LIMITS.channelFactor[1]}`;
  }
  if (new Set(s.channelMultipliers.map((m) => m.channelId)).size !== s.channelMultipliers.length) return 'channelMultipliers: a channel is listed twice';
  for (const k of ['dailyBonusHours', 'streakBonusHours'] as const) if (!numIn(s[k], RANK_LIMITS.bonusHours)) return `${k} must be ${RANK_LIMITS.bonusHours[0]}-${RANK_LIMITS.bonusHours[1]}`;
  if (!intIn(s.streakDays, RANK_LIMITS.streakDays)) return `streakDays must be ${RANK_LIMITS.streakDays[0]}-${RANK_LIMITS.streakDays[1]}`;
  if (s.streakDays > 0 && s.streakBonusHours <= 0) return 'streakBonusHours: hours for the streak';
  if (!numIn(s.bonusCapHours, RANK_LIMITS.bonusCapHours)) return `bonusCapHours must be ${RANK_LIMITS.bonusCapHours[0]}-${RANK_LIMITS.bonusCapHours[1]}`;
  return null;
}

/** Only the known fields, tiers ascending, ids without duplicates (call after rankSettingsProblem said null). */
export function cleanRankSettings(s: RankSettings): RankSettings {
  return {
    intervalSec: s.intervalSec,
    idleLimitMin: s.idleLimitMin,
    countMuted: s.countMuted,
    countAway: s.countAway,
    excludeGroupIds: [...new Set(s.excludeGroupIds)],
    tiers: s.tiers.map((t) => ({ hours: t.hours, groupId: t.groupId })).sort((a, b) => a.hours - b.hours),
    multipliers: s.multipliers.map((m) => ({ groupId: m.groupId, factor: m.factor })),
    removeLowerTiers: s.removeLowerTiers,
    decayDays: s.decayDays,
    channelMultipliers: s.channelMultipliers.map((m) => ({ channelId: m.channelId, factor: m.factor })),
    dailyBonusHours: s.dailyBonusHours,
    streakDays: s.streakDays,
    streakBonusHours: s.streakBonusHours,
    bonusCapHours: s.bonusCapHours,
  };
}

/** Index of the highest tier reached with `seconds` (tiers ascending), -1 below the first. */
export function rankTierIndex(seconds: number, tiers: readonly RankTier[]): number {
  let idx = -1;
  for (let i = 0; i < tiers.length; i++) if (seconds >= tiers[i].hours * 3600) idx = i;
  return idx;
}

/** How far a client is: current tier, next tier and the share of the way to it (0..1; 1 at the top). */
export function rankProgress(seconds: number, tiers: readonly RankTier[]): { tier: number; next: number | null; share: number } {
  const tier = rankTierIndex(seconds, tiers);
  const next = tier + 1 < tiers.length ? tier + 1 : null;
  if (next === null) return { tier, next, share: 1 };
  const from = tier >= 0 ? tiers[tier].hours * 3600 : 0;
  const to = tiers[next].hours * 3600;
  return { tier, next, share: to > from ? Math.min(1, Math.max(0, (seconds - from) / (to - from))) : 1 };
}

// --- What the page shows ---------------------------------------------------------------------

/** A flow with a rankCheck node on this virtual server (its times can be taken over once). */
export interface RankOldFlow {
  id: number;
  name: string;
  enabled: boolean;
  /** 'firstConnectionAge' flows count nothing, so there is nothing to take over from them. */
  mode: 'accumulatedTime' | 'firstConnectionAge';
  /** Clients with a stored time. */
  clients: number;
}

export interface RankFlowImportRow {
  cldbid: number;
  /** The highest time of this client across the flows, in hours. */
  hours: number;
  /** The rank system's time today, in hours (null = not counted yet). */
  currentHours: number | null;
  /** The client has a time in more than one of the flows. */
  inSeveralFlows: boolean;
}

export interface RankFlowImportPreview {
  flows: RankOldFlow[];
  /** Clients whose time would go up (the rank system keeps the higher value, nothing is added twice). */
  changes: number;
  total: number;
  /** The first RANK_IMPORT_PREVIEW_MAX rows, highest first. */
  rows: RankFlowImportRow[];
}

export const RANK_IMPORT_PREVIEW_MAX = 200;

export interface RankFlowImportResult {
  /** Clients whose time went up. */
  changed: number;
  /** Flows switched off. */
  flowsDisabled: number;
}

export interface RankSystemStatus {
  /** The backend reads the client list of this server on a timer. */
  running: boolean;
  lastTickAt: string | null;
  /** The last reading failed (server stopped, connection down); cleared by the next good one. */
  lastError: { at: string; note: string } | null;
  /** Tier groups TeamSpeak refused (deleted group, missing power); not tried again until the settings are saved. */
  groupErrors: Array<{ groupId: number; note: string }>;
  /** Clients with a stored time. */
  members: number;
}

export interface RankSystemView {
  enabled: boolean;
  settings: RankSettings;
  status: RankSystemStatus;
  /** Flows with a rankCheck node on this virtual server. */
  oldFlows: RankOldFlow[];
  /** Channels for the channel factors; empty when TeamSpeak could not be asked. */
  channels: Array<{ cid: number; name: string }>;
  /** Regular server groups (type 1) for the pickers; empty when TeamSpeak could not be asked. */
  groups: Array<{ sgid: number; name: string }>;
  /** The default group and protected groups cannot be tier groups. */
  blockedGroupIds: number[];
}

/** Codes of refused saves (the page words them). */
export const RANK_ERROR_CODES = {
  oldFlowsActive: 'RANK_OLD_FLOWS_ACTIVE',
  badTierGroup: 'RANK_BAD_TIER_GROUP',
} as const;

// --- Stage 2: the ranking, manual corrections, the portal function "Rank" ----------------------

/** One counted client in the ranking (admin page). */
export interface RankMemberEntry {
  cldbid: number;
  /** Null for a time taken over from an old flow until the client is seen. */
  uid: string | null;
  nickname: string;
  /** 1 = most time. */
  place: number;
  /** Weighted time, what the tiers use. */
  hours: number;
  /** Active time without the group factors. */
  activeHours: number;
  /** Index into the tiers (ascending), -1 below the first. */
  tier: number;
  /** Next tier's index, null at the top. */
  next: number | null;
  /** Share of the way to the next tier, 0..1 (1 at the top). */
  share: number;
  lastSeenAt: string | null;
  lastActiveAt: string | null;
}

export interface RankMembersPage {
  total: number;
  rows: RankMemberEntry[];
}

export const RANK_MEMBERS_PAGE_MAX = 100;
export const RANK_REASON_MIN = 3;
export const RANK_REASON_MAX = 200;
/** A correction can move a time by at most this much (and never below 0). */
export const RANK_ADJUST_HOURS_MAX = 1_000_000;

/** A manual correction: add (or take away, negative) hours, or set the time to a number of hours. Needs a reason. */
export interface RankAdjustBody {
  mode: 'add' | 'set';
  hours: number;
  reason: string;
}

export function rankAdjustProblem(b: RankAdjustBody): string | null {
  if (!b || typeof b !== 'object') return 'body missing';
  if (b.mode !== 'add' && b.mode !== 'set') return 'mode must be add or set';
  if (typeof b.hours !== 'number' || !Number.isFinite(b.hours) || Math.abs(b.hours) > RANK_ADJUST_HOURS_MAX) return 'hours must be a number';
  if (b.mode === 'set' && b.hours < 0) return 'hours must be 0 or more';
  if (b.mode === 'add' && b.hours === 0) return 'hours must not be 0';
  if (typeof b.reason !== 'string' || b.reason.trim().length < RANK_REASON_MIN || b.reason.length > RANK_REASON_MAX) return `reason: ${RANK_REASON_MIN}-${RANK_REASON_MAX} characters`;
  return null;
}

/** The time after a correction, in seconds (never below 0). */
export function rankAdjustedSeconds(current: number, b: Pick<RankAdjustBody, 'mode' | 'hours'>): number {
  return Math.max(0, b.mode === 'set' ? b.hours * 3600 : current + b.hours * 3600);
}

/** The answer to a correction: the client as it stands now, and what happened to its tier groups. */
export interface RankAdjustResult {
  member: RankMemberEntry;
  /** Null while the rank system is off, for an excluded client, or another identity on this database id. */
  groups: { added: number[]; removed: number[] } | null;
  /** TeamSpeak could not be reached for the groups; the time is saved anyway and the next tick gives the groups. */
  groupError: string | null;
}

export type RankAdjustmentSource = 'manual' | 'flow-import' | 'file-import' | 'decay' | 'identity-changed' | 'bonus';

/** One recorded change to a client's time that was not counted. */
export interface RankAdjustmentEntry {
  id: number;
  deltaHours: number;
  source: RankAdjustmentSource;
  reason: string;
  username: string;
  userAvatar?: UserAvatarRef;
  createdAt: string;
}

/** The portal page "Rank": the signed-in identity's own progress, and the top 10 when the admin allows it. */
export interface PortalRankView {
  /** The rank system is switched on for this virtual server. */
  running: boolean;
  /** In an excluded group when last seen: not counted. */
  excluded: boolean;
  hours: number;
  /** The tier reached, named by its server group; null below the first. */
  tier: { name: string; hours: number } | null;
  next: { name: string; hours: number } | null;
  share: number;
  /** Own place; null without counted time or when excluded. */
  place: number | null;
  /** Null when the admin did not switch the leaderboard on. Nickname, hours and place only. */
  leaderboard: Array<{ place: number; nickname: string; hours: number; me: boolean }> | null;
}

export const RANK_LEADERBOARD_SIZE = 10;

// --- Rank data as a file (#706): export, and import with a preview -----------------------------

/** One client in a rank data file; `hours` = the time the tiers use. */
export interface RankDataRow {
  uid: string;
  nickname: string;
  hours: number;
}

export interface RankDataExport {
  rows: RankDataRow[];
  /** Clients left out because TeamSpeak no longer knows their unique ID (times taken over from an old flow). */
  withoutUid: number;
}

/** add: on top of the time a client has; replace: the time becomes the file's. Clients not in the file stay as they are. */
export type RankDataImportMode = 'add' | 'replace';

export interface RankDataImportBody {
  mode: RankDataImportMode;
  fileName: string;
  rows: RankDataRow[];
}

/** unknown: this virtual server has no client with that unique ID, so the row is left out. */
export type RankDataImportStatus = 'new' | 'changed' | 'unchanged' | 'unknown';

export interface RankDataImportRow {
  uid: string;
  nickname: string;
  status: RankDataImportStatus;
  /** How often the unique ID is in the file; above 1 its highest time counts. */
  times: number;
  /** The time that counts from the file. */
  fileHours: number;
  /** The time in the rank system today (null = none). */
  currentHours: number | null;
  /** The time after the import (null = left out). */
  afterHours: number | null;
}

export interface RankDataImportPreview {
  counts: Record<RankDataImportStatus, number> & { duplicates: number };
  /** At most RANK_IMPORT_PREVIEW_MAX per status: duplicates first, then the highest time. */
  rows: RankDataImportRow[];
}

export interface RankDataImportResult {
  counts: RankDataImportPreview['counts'];
  /** Clients whose tier groups are being changed now; TeamSpeak takes a moment for many of them. */
  groupsFollow: number;
}

export const RANK_DATA_ROWS_MAX = 20_000;
export const RANK_DATA_FILE_NAME_MAX = 200;

/** What is wrong with an import, as a short English sentence; null when it can be read. */
export function rankDataImportProblem(b: RankDataImportBody): string | null {
  if (!b || typeof b !== 'object') return 'body missing';
  if (b.mode !== 'add' && b.mode !== 'replace') return 'mode must be add or replace';
  if (typeof b.fileName !== 'string' || b.fileName.length > RANK_DATA_FILE_NAME_MAX) return `fileName: at most ${RANK_DATA_FILE_NAME_MAX} characters`;
  if (!Array.isArray(b.rows) || !b.rows.length || b.rows.length > RANK_DATA_ROWS_MAX) return `rows: 1-${RANK_DATA_ROWS_MAX}`;
  const bad = b.rows.findIndex((r) => !r || typeof r.uid !== 'string' || !r.uid || r.uid.length > 128 || typeof r.nickname !== 'string' || !numIn(r.hours, RANK_LIMITS.hours));
  return bad >= 0 ? `rows: entry ${bad + 1} needs a unique ID, a nickname and hours from ${RANK_LIMITS.hours[0]} to ${RANK_LIMITS.hours[1]}` : null;
}
