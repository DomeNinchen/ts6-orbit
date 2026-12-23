import { useQuery } from '@tanstack/react-query';
import { statisticsApi, type MetricKind, type UserHistoryRange } from '../api/statistics.api';
import type { ServerRef } from './use-servers';

// The recorded user count of one virtual server, for the Statistics
// -> History tab. The backend measures continuously whether or not this page is
// open, so the chart is already full on first render. A new point exists once
// per sampling interval (a minute by default), so polling faster than that only
// re-downloads the same picture.
export function useUserHistory({ configId, sid }: ServerRef, range: UserHistoryRange) {
  return useQuery({
    queryKey: ['user-history', configId, sid, range],
    queryFn: () => statisticsApi.userHistory(configId, sid, range),
    refetchInterval: 60_000,
    // Switching the range keeps the current chart on screen until the new one
    // arrives instead of flashing the page loader - but only within the same
    // virtual server, so picking another server never shows the previous one's
    // numbers under the new name.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === configId && previousQuery?.queryKey[2] === sid
        ? previous
        : undefined,
  });
}

// The rolled-up bandwidth or ping of one virtual server, for the same
// tab. One row per sampling interval, so the same once-a-minute refresh applies.
export function useMetricHistory({ configId, sid }: ServerRef, metric: MetricKind, range: UserHistoryRange) {
  return useQuery({
    queryKey: ['metric-history', configId, sid, metric, range],
    queryFn: () => statisticsApi.metricHistory(configId, sid, metric, range),
    refetchInterval: 60_000,
    // As above, and additionally only within the same metric: the previous
    // answer is a different kind of chart when the switch was just flipped.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === configId &&
      previousQuery?.queryKey[2] === sid &&
      previousQuery?.queryKey[3] === metric
        ? previous
        : undefined,
  });
}
