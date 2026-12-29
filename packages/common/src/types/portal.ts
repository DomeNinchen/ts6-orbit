// Self-service portal (roadmap #28/#29): a separate, optional area for ordinary TeamSpeak users. They sign
// in with their TeamSpeak identity - a one-time code arrives as a private message in TeamSpeak - and see
// only their own data. Set up per virtual server by an admin; off by default.

// ---- the portal's functions ----------------------------------------------------

/**
 * Every function of the portal, in the order of its navigation. A later function adds itself here with
 * `alwaysOn: false`: it then starts switched off on every virtual server, an admin switches it on and may
 * limit it to server groups (`PortalSettings.features`), and its backend routes sit behind
 * `requirePortalFeature` (backend middleware/portal-auth.ts). The frontend needs a page for each id
 * (frontend portal/features.tsx) and the names under `portal.features.<id>` in the translations.
 */
export const PORTAL_FEATURES = [
  { id: 'profile', alwaysOn: true },
  { id: 'groups', alwaysOn: false },
  { id: 'rank', alwaysOn: false },
  { id: 'favorites', alwaysOn: false },
  { id: 'channel', alwaysOn: false },
  { id: 'tickets', alwaysOn: false },
] as const satisfies readonly PortalFeatureDefinition[];

export interface PortalFeatureDefinition {
  id: string;
  /** On for everyone who may sign in, not switchable (the profile). */
  alwaysOn: boolean;
}

export type PortalFeatureId = (typeof PORTAL_FEATURES)[number]['id'];

/** Who may use one switchable function on a virtual server. */
export interface PortalFeatureRights {
  enabled: boolean;
  /** Server groups whose members may use it; empty = everyone who may sign in to the portal. */
  groups: number[];
  /** Function 'groups' only: the server groups users may give themselves and take away again. */
  selectable?: number[];
  /** Function 'groups' only: how many of the selectable groups one identity may hold at once; 0 = no limit. */
  maxSelected?: number;
  /** Function 'rank' only: show the top 10 with nicknames to everyone who may open the function. */
  leaderboard?: boolean;
  /** Function 'channel' only: own channels are created below this channel; 0 = not chosen yet. */
  parentChannelId?: number;
  /** Function 'channel' only: the channel group the owner gets in the own channel; 0 = not chosen yet. */
  channelGroupId?: number;
  /** Function 'channel' only: an own channel nobody was in for this many days is deleted; 0 = never. */
  deleteEmptyDays?: number;
  /** Function 'tickets' only: a closed ticket is deleted after this many days, also while the function is off. */
  deleteClosedDays?: number;
}

/** The own settings of the function 'groups' (roadmap #30), filled in with their defaults. */
export interface PortalGroupSelection {
  selectable: number[];
  maxSelected: number;
}

export const PORTAL_GROUPS_MAX_SELECTED = 100;
/** Changes per identity and minute: every change notifies every client on the virtual server. */
export const PORTAL_GROUPS_CHANGES_PER_MINUTE = 10;

export function portalGroupSelection(s: PortalSettings): PortalGroupSelection {
  const rights = s.features.groups;
  return { selectable: rights?.selectable ?? [], maxSelected: rights?.maxSelected ?? 0 };
}

/** The own setting of the function 'rank' (roadmap #39): off unless the admin switched the leaderboard on. */
export function portalRankOptions(s: PortalSettings): { leaderboard: boolean } {
  return { leaderboard: s.features.rank?.leaderboard === true };
}

/** The own settings of the function 'channel' (#706). */
export interface PortalChannelOptions {
  parentChannelId: number;
  channelGroupId: number;
  deleteEmptyDays: number;
}

export const PORTAL_CHANNEL_EMPTY_DAYS_MAX = 365;
/** Changes per identity and minute: every change notifies every client on the virtual server. */
export const PORTAL_CHANNEL_CHANGES_PER_MINUTE = 10;
/** Measured on TeamSpeak 6.0.0-beta15: 40 characters (an emoji is one), the topic 255 bytes. */
export const PORTAL_CHANNEL_NAME_MAX = 40;
export const PORTAL_CHANNEL_TOPIC_BYTES = 255;
export const PORTAL_CHANNEL_PASSWORD_MAX = 100;

export function portalChannelOptions(s: PortalSettings): PortalChannelOptions {
  const { parentChannelId = 0, channelGroupId = 0, deleteEmptyDays = 0 } = s.features.channel ?? {};
  return { parentChannelId, channelGroupId, deleteEmptyDays };
}

/** Creating or changing the own channel. When changing, a missing field stays as it is; password '' = none. */
export interface PortalChannelBody {
  name?: string;
  topic?: string;
  password?: string;
}

const oneLine = (v: unknown): v is string => typeof v === 'string' && !/[\u0000-\u001f\u007f]/.test(v);

/** Which field TeamSpeak would refuse, or null. `create`: the name must be there. */
export function portalChannelProblem(b: PortalChannelBody, create: boolean): 'name' | 'topic' | 'password' | null {
  const { name, topic, password } = b;
  if (name === undefined ? create : !oneLine(name) || !name.trim() || [...name.trim()].length > PORTAL_CHANNEL_NAME_MAX) return 'name';
  if (topic !== undefined && (!oneLine(topic) || utf8Length(topic) > PORTAL_CHANNEL_TOPIC_BYTES)) return 'topic';
  if (password !== undefined && (!oneLine(password) || password.length > PORTAL_CHANNEL_PASSWORD_MAX)) return 'password';
  return null;
}
// This package has no DOM or Node types, so no TextEncoder.
const utf8Length = (text: string) => [...text].reduce((n, ch) => n + (ch < '\u0080' ? 1 : ch < '\u0800' ? 2 : ch.length === 1 ? 3 : 4), 0);

export const PORTAL_TICKETS_CLOSED_DAYS_DEFAULT = 365;
export const PORTAL_TICKETS_CLOSED_DAYS_MAX = 3650;

/** The own setting of the function 'tickets' (#706). */
export const portalTicketDays = (s: PortalSettings): number => s.features.tickets?.deleteClosedDays ?? PORTAL_TICKETS_CLOSED_DAYS_DEFAULT;

export type PortalGroupChangeProblem = 'notSelectable' | 'limit';

/**
 * Whether an identity holding `current` may take (`add`) or drop the group `sgid` under the admin's
 * rules: only selectable groups, and on taking one, no more selectable groups than maxSelected. The
 * group's type, the default group and protected groups are checked against TeamSpeak by the backend.
 */
export function portalGroupChangeProblem(sel: PortalGroupSelection, current: number[], sgid: number, add: boolean): PortalGroupChangeProblem | null {
  if (!sel.selectable.includes(sgid)) return 'notSelectable';
  if (!add || current.includes(sgid) || sel.maxSelected === 0) return null;
  const held = sel.selectable.filter((g) => current.includes(g)).length;
  return held >= sel.maxSelected ? 'limit' : null;
}

// ---- settings per virtual server -----------------------------------------------

export interface PortalSettings {
  enabled: boolean;
  /** Server groups whose members may sign in; empty = every identity on the virtual server. */
  allowedGroups: number[];
  /** The private message carrying the code; must contain {code}. */
  codeMessage: string;
  /**
   * Rights of the switchable functions, by function id. A function with no entry is off. A function
   * that needs settings of its own keeps them in its entry here (no schema change needed) and adds
   * them to portalSettingsProblem and normalizePortalSettings, which drop what they do not know.
   * normalizePortalSettings checks them per entry: a broken entry drops that one function, never the
   * whole portal.
   */
  features: Record<string, PortalFeatureRights>;
  /** The operator's privacy policy and legal notice, shown on every portal page; '' = none. */
  privacyUrl: string;
  imprintUrl: string;
}

export const PORTAL_CODE_PLACEHOLDER = '{code}';
export const PORTAL_CODE_MESSAGE_MAX = 1000;
export const PORTAL_CODE_LENGTH = 8;
export const PORTAL_CODE_TTL_MS = 10 * 60_000;
export const PORTAL_URL_MAX = 500;

const DEFAULT_CODE_MESSAGE = 'Your code for the self-service portal: {code}\nIt is valid for 10 minutes. If you did not ask for it, ignore this message.';

/** Fresh defaults (portal off). A function, so no caller can change a shared object. */
export function portalDefaults(): PortalSettings {
  return { enabled: false, allowedGroups: [], codeMessage: DEFAULT_CODE_MESSAGE, features: {}, privacyUrl: '', imprintUrl: '' };
}

const isGroupList = (v: unknown): v is number[] => Array.isArray(v) && v.every((g) => Number.isInteger(g) && g > 0);

function switchable(id: string, features: readonly PortalFeatureDefinition[]): boolean {
  return features.some((f) => f.id === id && !f.alwaysOn);
}

/**
 * '' or an absolute http(s) address. Anything else (javascript:, data:, a relative path) is refused:
 * the address ends up as a link on a public page.
 */
export function portalUrlProblem(url: unknown): string | null {
  if (typeof url !== 'string') return 'must be text';
  if (url === '') return null;
  if (url.length > PORTAL_URL_MAX) return `is longer than ${PORTAL_URL_MAX} characters`;
  if (!PORTAL_URL_PATTERN.test(url)) return 'must be a complete address starting with https:// or http://';
  return null;
}
// http(s)://, a host, then anything - no spaces or control characters anywhere (a browser would drop them
// and could make another address out of the rest).
const PORTAL_URL_PATTERN = /^https?:\/\/[^\u0000- \u007f/?#\\]+(?:[/?#][^\u0000- \u007f]*)?$/i;

/** The own settings of one function's entry: what is wrong with them (missing = defaults), or null. */
function featureExtrasProblem(id: string, rights: PortalFeatureRights): string | null {
  if (id === 'rank') return rights.leaderboard === undefined || typeof rights.leaderboard === 'boolean' ? null : 'leaderboard must be true or false';
  if (id === 'channel') {
    const { parentChannelId = 0, channelGroupId = 0, deleteEmptyDays = 0 } = rights;
    const min = rights.enabled ? 1 : 0;
    if (!(Number.isInteger(parentChannelId) && parentChannelId >= min)) return 'parentChannelId must be the id of a channel';
    if (!(Number.isInteger(channelGroupId) && channelGroupId >= min)) return 'channelGroupId must be the id of a channel group';
    return Number.isInteger(deleteEmptyDays) && deleteEmptyDays >= 0 && deleteEmptyDays <= PORTAL_CHANNEL_EMPTY_DAYS_MAX ? null : `deleteEmptyDays must be a whole number from 0 to ${PORTAL_CHANNEL_EMPTY_DAYS_MAX}`;
  }
  if (id === 'tickets') {
    const { deleteClosedDays: days = PORTAL_TICKETS_CLOSED_DAYS_DEFAULT } = rights;
    return Number.isInteger(days) && days >= 1 && days <= PORTAL_TICKETS_CLOSED_DAYS_MAX ? null : `deleteClosedDays must be a whole number from 1 to ${PORTAL_TICKETS_CLOSED_DAYS_MAX}`;
  }
  if (id !== 'groups') return null;
  if (rights.selectable !== undefined && !isGroupList(rights.selectable)) return 'selectable must be a list of server group ids';
  const max = rights.maxSelected;
  if (max !== undefined && !(Number.isInteger(max) && max >= 0 && max <= PORTAL_GROUPS_MAX_SELECTED)) return `maxSelected must be a whole number from 0 to ${PORTAL_GROUPS_MAX_SELECTED}`;
  return null;
}

/** The own settings of one function's entry, with defaults and without duplicates; {} for a function without any. */
function featureExtras(id: string, rights: PortalFeatureRights): Partial<PortalFeatureRights> {
  if (id === 'rank') return { leaderboard: rights.leaderboard ?? false };
  if (id === 'channel') return { parentChannelId: rights.parentChannelId ?? 0, channelGroupId: rights.channelGroupId ?? 0, deleteEmptyDays: rights.deleteEmptyDays ?? 0 };
  if (id === 'tickets') return { deleteClosedDays: rights.deleteClosedDays ?? PORTAL_TICKETS_CLOSED_DAYS_DEFAULT };
  if (id !== 'groups') return {};
  return { selectable: [...new Set(rights.selectable ?? [])], maxSelected: rights.maxSelected ?? 0 };
}

/** What is wrong with settings an admin wants to save, or null. Strict: unknown functions are refused. */
export function portalSettingsProblem(s: PortalSettings, features: readonly PortalFeatureDefinition[] = PORTAL_FEATURES): string | null {
  if (!s || typeof s !== 'object') return 'settings missing';
  if (typeof s.enabled !== 'boolean') return 'enabled must be true or false';
  if (!isGroupList(s.allowedGroups)) return 'allowedGroups must be a list of server group ids';
  if (typeof s.codeMessage !== 'string' || !s.codeMessage.includes(PORTAL_CODE_PLACEHOLDER)) return `codeMessage must contain ${PORTAL_CODE_PLACEHOLDER}`;
  if (s.codeMessage.length > PORTAL_CODE_MESSAGE_MAX) return `codeMessage is longer than ${PORTAL_CODE_MESSAGE_MAX} characters`;
  if (!s.features || typeof s.features !== 'object' || Array.isArray(s.features)) return 'features must be an object';
  for (const [id, rights] of Object.entries(s.features)) {
    if (!switchable(id, features)) return `features: ${id} is not a function that can be switched`;
    if (!rights || typeof rights !== 'object' || typeof rights.enabled !== 'boolean') return `features.${id}.enabled must be true or false`;
    if (!isGroupList(rights.groups)) return `features.${id}.groups must be a list of server group ids`;
    const extra = featureExtrasProblem(id, rights);
    if (extra) return `features.${id}.${extra}`;
  }
  for (const key of ['privacyUrl', 'imprintUrl'] as const) {
    const problem = portalUrlProblem(s[key]);
    if (problem) return `${key} ${problem}`;
  }
  return null;
}

/**
 * Settings as stored (or sent), reduced to what this version knows: unknown fields and functions are
 * dropped (a function this version does not have, e.g. after going back to an older version, must not
 * switch the whole portal off), duplicates removed. Anything else that is broken gives the defaults,
 * which keep the portal off.
 */
export function normalizePortalSettings(raw: unknown, features: readonly PortalFeatureDefinition[] = PORTAL_FEATURES): PortalSettings {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const d = portalDefaults();
  const s: PortalSettings = {
    enabled: r.enabled === undefined ? d.enabled : (r.enabled as boolean),
    allowedGroups: isGroupList(r.allowedGroups) ? [...new Set(r.allowedGroups)] : (r.allowedGroups === undefined ? d.allowedGroups : (r.allowedGroups as number[])),
    codeMessage: r.codeMessage === undefined ? d.codeMessage : (r.codeMessage as string),
    features: {},
    privacyUrl: r.privacyUrl === undefined ? d.privacyUrl : (r.privacyUrl as string),
    imprintUrl: r.imprintUrl === undefined ? d.imprintUrl : (r.imprintUrl as string),
  };
  const f = r.features;
  if (f && typeof f === 'object' && !Array.isArray(f)) {
    for (const [id, rights] of Object.entries(f as Record<string, unknown>)) {
      if (!switchable(id, features) || !rights || typeof rights !== 'object') continue;
      const { enabled, groups } = rights as Record<string, unknown>;
      if (typeof enabled !== 'boolean' || !isGroupList(groups) || featureExtrasProblem(id, rights as PortalFeatureRights)) continue;
      s.features[id] = { enabled, groups: [...new Set(groups)], ...featureExtras(id, rights as PortalFeatureRights) };
    }
  }
  return portalSettingsProblem(s, features) ? portalDefaults() : s;
}

// ---- answers of the portal API -------------------------------------------------

/** One selectable group on the portal page "Groups". */
export interface PortalGroupEntry {
  sgid: number;
  name: string;
  member: boolean;
  /** A running temporary membership (R13): shown, but not taken away through the portal. */
  temporary: boolean;
}

export interface PortalGroupsView {
  groups: PortalGroupEntry[];
  /** 0 = no limit. */
  maxSelected: number;
  /** After a change: 'already' when TeamSpeak had it that way already (already in / already out). */
  result?: 'changed' | 'already';
}

/** Admin page: what TeamSpeak says about each regular server group, for the list of selectable groups. */
export interface PortalGroupCheck {
  sgid: number;
  name: string;
  /** Why it can never be selectable: the virtual server's default group, or a protected group (R8). */
  blocked: 'default' | 'protected' | null;
  /** The connection that gives the groups lacks the power for this one (TeamSpeak would answer 2568). */
  tooPowerful: boolean;
  /** Permissions the group grants beyond its look and its own protection (warning, not a block). */
  rights: string[];
}

/** The page "Favorites" (#704): the own list and the music bots it can be played on. */
export interface PortalFavoritesView {
  favorites: { id: number; title: string; artist: string | null; url: string | null }[];
  bots: { id: number; name: string; nowPlaying: string | null }[];
  /** Whether the right of the chat command !play covers this identity. */
  mayPlay: boolean;
}

/** A favorite was requested: playing right away, or waiting at `position` (1 = plays next) in the bot's queue. */
export interface PortalFavoritePlayed {
  queued: boolean;
  position: number;
}

/** The page "Own channel" (#706), read live from TeamSpeak. */
export interface PortalChannelView {
  /** null: this identity has none (or somebody deleted it in TeamSpeak). */
  channel: {
    name: string;
    topic: string;
    hasPassword: boolean;
    /** People in it and in the channels below it right now. */
    people: number;
    /** When it is deleted if nobody joins until then; null = never, or somebody is in it. */
    deletedAt: string | null;
  } | null;
  /** The channel it is created below; null = the admin's choice is gone, so no new one can be created. */
  parentName: string | null;
  /** 0 = empty channels stay. */
  deleteEmptyDays: number;
}

/** A virtual server the portal is open on, for the sign-in page. */
export interface PortalServerEntry {
  configId: number;
  sid: number;
  name: string;
  privacyUrl: string;
  imprintUrl: string;
}

export interface PortalTokens {
  accessToken: string;
  refreshToken: string;
}

/** "My profile": only the signed-in identity's own data, plus what the portal frame needs. */
export interface PortalProfile {
  serverName: string;
  uid: string;
  nickname: string;
  online: boolean;
  groups: { sgid: number; name: string }[];
  linkedAt: string;
  /** The functions this identity may open right now, in navigation order. */
  features: PortalFeatureId[];
  privacyUrl: string;
  imprintUrl: string;
}

/** One linked identity, for the admin's list. */
export interface PortalLinkEntry {
  id: number;
  uid: string;
  nickname: string;
  cldbid: number;
  createdAt: string;
  lastLoginAt: string;
}
