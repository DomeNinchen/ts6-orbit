// Settings that follow a user's account instead of one browser. Each has a key, a shape
// and a parser: the backend runs the parser on everything it is asked to store and the
// frontend on everything it reads back, so a value that is broken (edited by hand, or
// written by another version) counts as "not set" rather than breaking the page.

/** How wide a dashboard tile is on a wide screen: 1 = a third of the row, 2 = two thirds, 3 = the whole row. */
export type DashboardTileWidth = 1 | 2 | 3;

export interface DashboardTileSetting {
  /** The tile's stable id, as the frontend's tile registry names it. */
  id: string;
  width: DashboardTileWidth;
  /** Kept in the list but not shown, so switching it back on keeps its place and width. */
  hidden?: boolean;
}

/** One user's dashboard: the tiles in the order they appear. A tile the list does not mention is the frontend's to place. */
export interface DashboardLayoutSetting {
  tiles: DashboardTileSetting[];
}

export interface UserSettings {
  dashboardLayout?: DashboardLayoutSetting;
  /** Minutes without input after which the channel tree shows a client as idle. */
  channelTreeIdleMinutes?: number;
  /** The "Online by group" dashboard tile: the chosen server groups per virtual server ("configId:sid"), in display order. */
  onlineGroups?: OnlineGroupsSetting;
  /** Heights of the areas that grow with their content: the channel tree, the long dashboard tiles and the lists of a few pages. */
  channelTreeHeight?: AreaHeight;
  onlineGroupsHeight?: AreaHeight;
  botFlowsHeight?: AreaHeight;
  musicBotsHeight?: AreaHeight;
  supportQueueHeight?: AreaHeight;
  filesHeight?: AreaHeight;
  iconsHeight?: AreaHeight;
  permissionsHeight?: AreaHeight;
  serverGroupsHeight?: AreaHeight;
}

/** As tall as the content, filling the free window space (scrolling inside), or a fixed number of pixels. */
export type AreaHeight = 'auto' | 'fill' | number;

/** One group of the "Online by group" tile and how many of its online members it lists before "+N more". */
export interface OnlineGroupChoice {
  sgid: number;
  limit: number;
}

/** Keyed by "configId:sid": server group ids only mean something on their own virtual server. */
export type OnlineGroupsSetting = Record<string, OnlineGroupChoice[]>;

export const USER_SETTING_KEYS = [
  'dashboardLayout', 'channelTreeIdleMinutes', 'onlineGroups',
  'channelTreeHeight', 'onlineGroupsHeight', 'botFlowsHeight', 'musicBotsHeight', 'supportQueueHeight',
  'filesHeight', 'iconsHeight', 'permissionsHeight', 'serverGroupsHeight',
] as const satisfies readonly (keyof UserSettings)[];
export type UserSettingKey = (typeof USER_SETTING_KEYS)[number];
/** The settings that hold an AreaHeight. */
export type AreaHeightKey = Extract<UserSettingKey, `${string}Height`>;

export function isUserSettingKey(key: string): key is UserSettingKey {
  return (USER_SETTING_KEYS as readonly string[]).includes(key);
}

/** Far more than the dashboard has tiles; it only bounds what a client can make the server store. */
export const DASHBOARD_LAYOUT_MAX_TILES = 32;
const TILE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,31}$/;

/** The cleaned layout, or null when the value is not a usable one (wrong shape, unknown width, duplicate id, too many tiles). */
function parseDashboardLayout(raw: unknown): DashboardLayoutSetting | null {
  const input = (raw as { tiles?: unknown } | null)?.tiles;
  if (!Array.isArray(input) || input.length > DASHBOARD_LAYOUT_MAX_TILES) return null;

  const seen = new Set<string>();
  const tiles: DashboardTileSetting[] = [];
  for (const entry of input) {
    if (typeof entry !== 'object' || entry === null) return null;
    const { id, width, hidden } = entry as Record<string, unknown>;
    if (typeof id !== 'string' || !TILE_ID_PATTERN.test(id) || seen.has(id)) return null;
    if (width !== 1 && width !== 2 && width !== 3) return null;
    if (hidden !== undefined && typeof hidden !== 'boolean') return null;
    seen.add(id);
    tiles.push(hidden ? { id, width, hidden } : { id, width });
  }
  return { tiles };
}

/** The channel tree's idle threshold when the user has not picked one. */
export const CHANNEL_TREE_IDLE_MINUTES_DEFAULT = 5;
/** A whole number of minutes from 1 to a day. */
function parseIdleMinutes(raw: unknown): number | null {
  return Number.isInteger(raw) && (raw as number) >= 1 && (raw as number) <= 1440 ? (raw as number) : null;
}

export const AREA_HEIGHT_MIN = 200;
export const AREA_HEIGHT_MAX = 2000;
function parseAreaHeight(raw: unknown): AreaHeight | null {
  if (raw === 'auto' || raw === 'fill') return raw;
  return Number.isInteger(raw) && (raw as number) >= AREA_HEIGHT_MIN && (raw as number) <= AREA_HEIGHT_MAX ? (raw as number) : null;
}

/** Members listed per group when the user has not changed it. */
export const ONLINE_GROUPS_LIMIT_DEFAULT = 5;
export const ONLINE_GROUPS_LIMIT_MAX = 50;
/** Per virtual server; far more than fit on a tile. */
export const ONLINE_GROUPS_MAX_GROUPS = 20;
/** Bounds how many servers one user can make the backend store a choice for. */
export const ONLINE_GROUPS_MAX_SERVERS = 64;
const SERVER_KEY_PATTERN = /^[1-9]\d{0,8}:[1-9]\d{0,8}$/;

/** The cleaned choice, or null when the value is not usable (wrong shape, duplicate group, out-of-range limit, too many entries). */
function parseOnlineGroups(raw: unknown): OnlineGroupsSetting | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > ONLINE_GROUPS_MAX_SERVERS) return null;
  const out: OnlineGroupsSetting = {};
  for (const [server, list] of entries) {
    if (!SERVER_KEY_PATTERN.test(server) || !Array.isArray(list) || list.length > ONLINE_GROUPS_MAX_GROUPS) return null;
    const seen = new Set<number>();
    const choices: OnlineGroupChoice[] = [];
    for (const entry of list) {
      const { sgid, limit } = (entry ?? {}) as Record<string, unknown>;
      if (!Number.isInteger(sgid) || (sgid as number) <= 0 || seen.has(sgid as number)) return null;
      if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > ONLINE_GROUPS_LIMIT_MAX) return null;
      seen.add(sgid as number);
      choices.push({ sgid: sgid as number, limit: limit as number });
    }
    out[server] = choices;
  }
  return out;
}

const PARSERS: { [K in UserSettingKey]: (raw: unknown) => UserSettings[K] | null } = {
  dashboardLayout: parseDashboardLayout,
  channelTreeIdleMinutes: parseIdleMinutes,
  onlineGroups: parseOnlineGroups,
  channelTreeHeight: parseAreaHeight,
  onlineGroupsHeight: parseAreaHeight,
  botFlowsHeight: parseAreaHeight,
  musicBotsHeight: parseAreaHeight,
  supportQueueHeight: parseAreaHeight,
  filesHeight: parseAreaHeight,
  iconsHeight: parseAreaHeight,
  permissionsHeight: parseAreaHeight,
  serverGroupsHeight: parseAreaHeight,
};

/** The cleaned value for `key` (unknown fields dropped), or null when `raw` is not a valid one. */
export function parseUserSetting<K extends UserSettingKey>(key: K, raw: unknown): UserSettings[K] | null {
  return PARSERS[key](raw);
}
