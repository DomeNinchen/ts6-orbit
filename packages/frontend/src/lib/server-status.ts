import type { VirtualServerOverview } from '@ts6/common';

/**
 * Whether a failed request means the TeamSpeak server did not answer (the backend's code -1). Anything
 * else, like this app's own backend being away or a refused API key, says nothing about the server.
 */
export function isServerOffline(error: unknown): boolean {
  return (error as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code === -1;
}

/** One server in the overview of all servers. Its connection stands in for it (sid null) until it answered once. */
export interface OverviewServer extends Omit<VirtualServerOverview, 'sid' | 'state'> {
  sid: number | null;
  state: VirtualServerOverview['state'] | 'unreachable';
}

/** What the overview shows when a connection could not be read: the servers it had before, now without figures. */
export function unreadableServers(before: OverviewServer[] | undefined, connection: string, error: unknown): OverviewServer[] {
  const state = isServerOffline(error) ? 'unreachable' : 'unknown';
  return (before ?? [{ sid: null, name: connection }]).map(({ sid, name }) => ({ sid, name, state, stats: null }));
}
