import { useState } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { dashboardApi } from '../api/dashboard.api';
import { useServerStore } from '../stores/server.store';
import { unreadableServers, type OverviewServer } from '../lib/server-status';
import { serverCapabilities, useServers } from './use-servers';

export function useDashboard() {
  const { selectedConfigId, selectedSid } = useServerStore();
  return useQuery({
    queryKey: ['dashboard', selectedConfigId, selectedSid],
    queryFn: () => dashboardApi.get(selectedConfigId!, selectedSid!),
    enabled: !!selectedConfigId && !!selectedSid,
    refetchInterval: 10000,
  });
}

/**
 * A query that has no data yet drops its error each time it tries again. This keeps the last one until
 * data arrives or `key` changes, so an error view does not blink with every attempt.
 */
export function useStickyError(query: { data: unknown; error: unknown }, key: string): unknown {
  const [last, setLast] = useState<{ key: string; error: unknown } | null>(null);
  if (query.error && (last?.error !== query.error || last?.key !== key)) setLast({ key, error: query.error });
  return query.error ?? (query.data === undefined && last?.key === key ? last.error : null);
}

// The last 24 hours of the recorded user count, for the dashboard's history
// card. Recorded by the backend around the clock, so it is already full on first
// render; a new point exists once per sampling interval (a minute by default),
// so polling faster would only re-download the same picture.
export function useDashboardUserHistory() {
  const { selectedConfigId, selectedSid } = useServerStore();
  return useQuery({
    queryKey: ['dashboard-user-history', selectedConfigId, selectedSid],
    queryFn: () => dashboardApi.userHistory(selectedConfigId!, selectedSid!),
    enabled: !!selectedConfigId && !!selectedSid,
    refetchInterval: 60_000,
  });
}

// The last 20 minutes of bandwidth and ping, measured by the backend
// continuously rather than only while a dashboard is open - so the charts show
// a full window on the very first render. This is their only data source: the
// page does not append points of its own, which would mix its own 10s cadence
// into the sampler's 30s one and push real history out of the window. Polled
// at the sampler's own interval, since that is how often a new point exists.
export function useBandwidthHistory() {
  const { selectedConfigId, selectedSid } = useServerStore();
  return useQuery({
    queryKey: ['bandwidth-history', selectedConfigId, selectedSid],
    queryFn: () => dashboardApi.bandwidthHistory(selectedConfigId!, selectedSid!),
    enabled: !!selectedConfigId && !!selectedSid,
    refetchInterval: 30000,
  });
}

export interface OverviewPanel extends Omit<OverviewServer, 'state'> {
  configId: number;
  connection: string;
  state: OverviewServer['state'] | 'loading';
}

/**
 * The servers of every connection for the overview, those that are not running or not reachable last;
 * undefined until the connections are known. Every connection is asked on its own, so a slow one only
 * keeps its own panel waiting. A failed read is a result here, not an error: otherwise a panel would
 * go back to loading with every new attempt. With `only`, just that connection is asked.
 */
export function useServersOverview(only?: number | null): OverviewPanel[] | undefined {
  const { data: servers, isPending } = useServers();
  const queryClient = useQueryClient();
  // Without WebQuery there are no figures: such a connection has no dashboard either.
  const connections: { id: number; name: string }[] = (Array.isArray(servers) ? servers : []).filter((s: any) => serverCapabilities(s).hasWebQuery && (!only || s.id === only));
  const answers = useQueries({
    queries: connections.map(({ id, name }) => {
      const queryKey = ['dashboard-overview', id];
      return {
        queryKey,
        queryFn: (): Promise<OverviewServer[]> => dashboardApi.overview(id)
          .catch((err) => unreadableServers(queryClient.getQueryData(queryKey), name, err)),
        refetchInterval: 10_000,
      };
    }),
  });
  if (isPending) return undefined;
  const rank = (p: OverviewPanel) => (p.stats ? 0 : p.state === 'loading' ? 1 : 2);
  return connections
    .flatMap(({ id, name }, i): OverviewPanel[] => (answers[i].data ?? [{ sid: null, port: null, name, state: 'loading' as const, stats: null }])
      .map((server) => ({ ...server, configId: id, connection: name })))
    .sort((a, b) => rank(a) - rank(b));
}
