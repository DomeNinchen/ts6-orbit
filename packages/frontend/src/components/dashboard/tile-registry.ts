import type { ComponentType } from 'react';
import { parseUserSetting, type DashboardTileSetting, type DashboardTileWidth, type UserPermission } from '@ts6/common';
import { DashboardUserHistoryCard } from '@/components/statistics/DashboardUserHistoryCard';
import { OnlineUsersTile, ChannelsTile, UptimeTile, PingTile } from './StatTiles';
import { BandwidthTile } from './BandwidthTile';
import { CapacityTile } from './CapacityTile';
import { BotFlowsTile } from './BotFlowsTile';
import { MusicBotsTile } from './MusicBotsTile';
import { SupportQueueTile } from './SupportQueueTile';
import { OnlineGroupsTile } from './OnlineGroupsTile';
import { ServerMonitoringTile } from './ServerMonitoringTile';
import { SystemTile } from './SystemTile';
import type { TileProps } from './tile-types';

interface TileDef {
  component: ComponentType<TileProps>;
  /** i18n key of the tile's name in the customise mode. */
  labelKey: string;
  /** i18n key of a note shown under the name in the customise mode. */
  hintKey?: string;
  /** Without it the tile is neither shown nor offered in the customise mode. */
  permission?: UserPermission;
  /** Only for admins: about the manager itself, which no permission covers. */
  adminOnly?: boolean;
}

/** The dashboard's building blocks, by their stable id - the id is what a user's stored layout refers to. */
const DASHBOARD_TILES: Record<string, TileDef> = {
  serverMonitoring: { component: ServerMonitoringTile, labelKey: 'pages.dashboard.serverMonitoring' },
  onlineUsers: { component: OnlineUsersTile, labelKey: 'pages.dashboard.onlineUsers' },
  channels: { component: ChannelsTile, labelKey: 'pages.dashboard.channels' },
  uptime: { component: UptimeTile, labelKey: 'pages.dashboard.uptime' },
  ping: { component: PingTile, labelKey: 'pages.dashboard.ping' },
  userHistory: { component: DashboardUserHistoryCard, labelKey: 'pages.dashboard.userHistory.title' },
  bandwidth: { component: BandwidthTile, labelKey: 'pages.dashboard.bandwidth' },
  capacity: { component: CapacityTile, labelKey: 'pages.dashboard.serverCapacity' },
  botFlows: { component: BotFlowsTile, labelKey: 'pages.dashboard.botFlows', hintKey: 'pages.dashboard.tiles.botFlowsHint' },
  musicBots: { component: MusicBotsTile, labelKey: 'nav.items.musicBots', hintKey: 'pages.dashboard.tiles.musicBotsHint', permission: 'music.manage' },
  supportQueue: { component: SupportQueueTile, labelKey: 'pages.dashboard.supportQueue.title', hintKey: 'pages.dashboard.tiles.supportQueueHint', permission: 'server.view' },
  onlineGroups: { component: OnlineGroupsTile, labelKey: 'pages.dashboard.onlineGroups.title', hintKey: 'pages.dashboard.tiles.onlineGroupsHint', permission: 'groups.view' },
  system: { component: SystemTile, labelKey: 'pages.system.title', hintKey: 'pages.dashboard.tiles.systemHint', adminOnly: true },
};

/**
 * The single-number tiles. The Lounge layout says all four in its lead sentence, so it never
 * shows them; its customise mode marks them instead of offering a switch that does nothing.
 */
export const LOUNGE_LEAD_TILES: ReadonlySet<string> = new Set(['onlineUsers', 'channels', 'uptime', 'ping']);

/** Own keys only: a stored id like "constructor" must not resolve to something on Object.prototype. */
export function tileDef(id: string): TileDef | undefined {
  return Object.prototype.hasOwnProperty.call(DASHBOARD_TILES, id) ? DASHBOARD_TILES[id] : undefined;
}

// Spelled out so Tailwind sees the full class names. Below `lg` every tile takes the full width.
export const TILE_WIDTH_CLASS: Record<DashboardTileWidth, string> = {
  1: 'lg:col-span-1',
  2: 'lg:col-span-2',
  3: 'lg:col-span-3',
};

/**
 * The layout everyone starts with, and what "Reset" goes back to. In Cockpit the server monitoring
 * panel stands in for the four single-number tiles. In Lounge the lead sentence says those numbers, so
 * the panel starts off there; the single tiles stay on (Lounge never shows them) because a layout
 * saved in Lounge also applies in Cockpit, which would otherwise show neither.
 */
export const defaultLayout = (lounge: boolean): DashboardTileSetting[] => [
  { id: 'serverMonitoring', width: 3, hidden: lounge },
  { id: 'onlineUsers', width: 1, hidden: !lounge },
  { id: 'channels', width: 1, hidden: !lounge },
  { id: 'uptime', width: 1, hidden: !lounge },
  { id: 'ping', width: 3, hidden: !lounge },
  { id: 'userHistory', width: 3 },
  { id: 'bandwidth', width: 2 },
  { id: 'capacity', width: 1 },
  { id: 'botFlows', width: 3 },
  { id: 'musicBots', width: 3 },
  { id: 'supportQueue', width: 2 },
  { id: 'onlineGroups', width: 1 },
  { id: 'system', width: 1 },
];

/**
 * The layout to show for a stored value: its tiles in its order with ids this version does not
 * know dropped, then every tile it does not mention (one added in a later version) at the end,
 * as the default layout has it. Anything unusable gives the default layout.
 */
export function resolveLayout(stored: unknown, defaults: DashboardTileSetting[]): DashboardTileSetting[] {
  const parsed = parseUserSetting('dashboardLayout', stored);
  if (!parsed) return defaults;
  const tiles = parsed.tiles.filter((t) => tileDef(t.id));
  const listed = new Set(tiles.map((t) => t.id));
  return [...tiles, ...defaults.filter((t) => !listed.has(t.id))];
}

/** Whether a layout is the default one - saving it then removes the stored layout instead, so the user keeps following the default. */
export function isDefaultLayout(layout: DashboardTileSetting[], base: DashboardTileSetting[]): boolean {
  const plain = (l: DashboardTileSetting[]) => JSON.stringify(l.map((t) => [t.id, t.width, !!t.hidden]));
  return plain(layout) === plain(base);
}

/** The tiles of a layout this user may see (a tile with a permission they lack, or for admins only, is left out). */
export function tilesFor(layout: DashboardTileSetting[], can: (p: UserPermission) => boolean, isAdmin: boolean): DashboardTileSetting[] {
  return layout.filter((t) => { const def = tileDef(t.id); return (!def?.adminOnly || isAdmin) && (!def?.permission || can(def.permission)); });
}
