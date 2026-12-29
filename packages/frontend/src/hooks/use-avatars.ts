import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ClientAvatar } from '@ts6/common';
import { avatarsApi } from '@/api/avatars.api';
import { useServerStore } from '@/stores/server.store';

const byUid = (avatars: ClientAvatar[]) => new Map(avatars.map((a) => [a.uid, a]));

/** The avatars of the selected virtual server by unique ID. Empty without SSH access: the lists work without pictures. */
export function useAvatars() {
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return useQuery({
    queryKey: ['avatars', c, s],
    queryFn: () => avatarsApi.list(c!, s!),
    select: byUid,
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
