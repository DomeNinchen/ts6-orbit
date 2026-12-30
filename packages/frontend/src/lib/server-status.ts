import type { VirtualServerOverview } from '@ts6/common';
import type { OverviewPanel } from '../hooks/use-dashboard';

/**
 * Whether a failed request means the TeamSpeak server did not answer (the backend's code -1). Anything
 * else, like this app's own backend being away or a refused API key, says nothing about the server.
 */
export function isServerOffline(error: unknown): boolean {
  return (error as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code === -1;
}

/** One server in the overview of all servers. Its connection stands in for it (sid null) until it answered once. */
export interface OverviewServer extends Omit<VirtualServerOverview, 'sid' | 'port' | 'state'> {
  sid: number | null;
  port: number | null;
  state: VirtualServerOverview['state'] | 'unreachable';
  /** The failed request, when the whole connection could not be read. */
  error?: unknown;
}

/** What the overview shows when a connection could not be read: the servers it had before, now without figures. */
export function unreadableServers(before: OverviewServer[] | undefined, connection: string, error: unknown): OverviewServer[] {
  const state = isServerOffline(error) ? 'unreachable' : 'unknown';
  return (before ?? [{ sid: null, port: null, name: connection }]).map(({ sid, port, name }) => ({ sid, port, name, state, error, stats: null }));
}

/** A whole TeamSpeak instance, which is one connection, with how many of its virtual servers run. */
export interface InstancePanel extends OverviewPanel {
  online: number;
  total: number;
}

/** The connections behind these servers, those that answer first. One that lists its virtual servers does, even if none of them runs. */
export function instancesOf(servers: OverviewPanel[]): InstancePanel[] {
  const instances = new Map<number, InstancePanel>();
  for (const { configId, connection, state } of servers) {
    const instance = instances.get(configId) ?? { configId, connection, sid: null, port: null, name: connection, state, stats: null, online: 0, total: 0 };
    if (state === 'online' || state === 'stopped') instance.state = 'online';
    if (state !== 'stopped') instance.online++;
    instance.total++;
    instances.set(configId, instance);
  }
  return [...instances.values()].sort((a, b) => Number(b.state === 'online') - Number(a.state === 'online'));
}
