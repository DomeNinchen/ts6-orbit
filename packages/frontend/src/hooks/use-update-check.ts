import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { updateCheckApi } from '../api/update-check.api';

export function useUpdateCheck() {
  return useQuery({
    queryKey: ['update-check'],
    queryFn: updateCheckApi.get,
    staleTime: 60 * 60 * 1000, // backend itself only re-checks GitHub every 6h - no point polling more often than this
    refetchOnWindowFocus: false,
    refetchInterval: (q) => (q.state.data && !q.state.data.checkedAt && !q.state.data.failure ? 5000 : false), // a backend that has just started is still checking
  });
}

export function useRecheckUpdate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: updateCheckApi.recheck,
    onSettled: () => qc.invalidateQueries({ queryKey: ['update-check'] }), // a failed check has news too: its reason
  });
}
