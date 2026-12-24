import { matchPath } from 'react-router';

/** The pages that can show all servers at once (Issues #577, #596). Every other page keeps working on a single one. */
const ALL_SERVERS_PAGES = ['/dashboard', '/bots', '/bots/approvals', '/connection-journal', '/server-stats'];

/** `search` is the address's query string: of the settings only the Streaming tab is about servers. */
export const canShowAllServers = (pathname: string, search = ''): boolean =>
  ALL_SERVERS_PAGES.some((page) => matchPath(page, pathname) !== null)
  || (matchPath('/settings', pathname) !== null && new URLSearchParams(search).get('tab') === 'streaming');

/** Whether something made on one virtual server belongs to the chosen one. Without a virtual server (voice-only or unreachable connection) the connection decides. */
export const isOnServer = (item: { serverConfigId: number; virtualServerId: number }, configId: number | null, sid: number | null): boolean =>
  item.serverConfigId === configId && (!sid || Number(item.virtualServerId) === Number(sid));
