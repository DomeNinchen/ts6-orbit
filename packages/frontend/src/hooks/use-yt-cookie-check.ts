import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { ytCookieCheckApi } from '../api/yt-cookie-check.api';
import { toastError } from '../lib/toast-error';

export function useYtCookieCheck() {
  return useQuery({
    queryKey: ['yt-cookie-check'],
    queryFn: ytCookieCheckApi.get,
    staleTime: 60 * 60 * 1000, // backend itself only re-checks every 6h - no point polling more often than this
    refetchOnWindowFocus: false,
    refetchInterval: (q) => (q.state.data && !q.state.data.checkedAt && !q.state.data.failure ? 5000 : false), // a backend that has just started is still checking
  });
}

export function useRecheckYtCookies() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ytCookieCheckApi.recheck,
    onError: toastError,
    onSuccess: (data) => qc.setQueryData(['yt-cookie-check'], data),
  });
}
