import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { avatarsApi } from '@/api/avatars.api';
import { useServerStore } from '@/stores/server.store';

/** The avatars of the selected virtual server by unique ID. Empty without SSH access: the lists work without pictures. */
export function useAvatars() {
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return useQuery({
    queryKey: ['avatars', c, s],
    // Sorted once here, not in every row that asks
    queryFn: async () => Object.fromEntries((await avatarsApi.list(c!, s!)).map((a) => [a.uid, a])),
    enabled: !!c && !!s,
    refetchInterval: 60_000,
    retry: false,
  }).data;
}

export function useDeleteAvatar() {
  const qc = useQueryClient();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return useMutation({
    mutationFn: (cldbid: number) => avatarsApi.delete(c!, s!, cldbid),
    // Also after a failure: somebody else may have deleted it first
    onSettled: () => Promise.all([
      qc.invalidateQueries({ queryKey: ['avatars', c, s] }),
      qc.invalidateQueries({ queryKey: ['client-database-details'] }),
    ]),
  });
}
