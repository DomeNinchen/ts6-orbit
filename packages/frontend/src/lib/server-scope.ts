import { matchPath } from 'react-router';

/** The pages that can show all servers at once (Issues #577, #596, #653, #682, #731). Every other page keeps working on a single one. */
const ALL_SERVERS_PAGES = ['/dashboard', '/bots', '/bots/approvals', '/connection-journal', '/servers', '/server-stats', '/music-bots', '/system'];

/** `search` is the address's query string: of the settings only the Streaming tab is about servers. */
export const canShowAllServers = (pathname: string, search = ''): boolean =>
  ALL_SERVERS_PAGES.some((page) => matchPath(page, pathname) !== null)
  || (matchPath('/settings', pathname) !== null && new URLSearchParams(search).get('tab') === 'streaming');

/** Whether something made on one virtual server belongs to the chosen one. Without a virtual server (voice-only or unreachable connection) the connection decides. */
export const isOnServer = (item: { serverConfigId: number; virtualServerId: number }, configId: number | null, sid: number | null): boolean =>
  item.serverConfigId === configId && (!sid || Number(item.virtualServerId) === Number(sid));

/** A row of the virtual server list; WebQuery sends numbers as text. */
export interface VirtualServerPort { virtualserver_id: number | string; virtualserver_port?: number | string }

/** isOnServer for a music bot: its virtual server is the one with its voice port. With none of `virtualServers` on that port the connection decides, so no bot disappears. */
export const isMusicBotOnServer = (bot: { serverConfigId: number; voicePort: number }, configId: number | null, sid: number | null, virtualServers: VirtualServerPort[]): boolean => {
  const own = virtualServers.find((v) => Number(v.virtualserver_port) === bot.voicePort);
  return bot.serverConfigId === configId && (!sid || !own || Number(own.virtualserver_id) === Number(sid));
};
