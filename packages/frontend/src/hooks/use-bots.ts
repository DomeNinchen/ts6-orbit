import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { botsApi } from '../api/bots.api';

export function useBots() {
  return useQuery({
    queryKey: ['bots'],
    queryFn: botsApi.list,
  });
}

/** Approvals flows ask for (#49), polled like the executions panel; `enabled` false for users without bots.approve, `on` narrows the decided ones. */
export function useFlowApprovals({ enabled = true, on }: { enabled?: boolean; on?: { configId: number; sid?: number } } = {}) {
  return useQuery({
    queryKey: ['flow-approvals', on?.configId, on?.sid],
    queryFn: () => botsApi.approvals(on),
    refetchInterval: 5000,
    enabled,
  });
}

export function useBot(id: number | null) {
  return useQuery({
    queryKey: ['bot', id],
    queryFn: () => botsApi.get(id!),
    enabled: !!id,
  });
}

export function useCreateBot() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: any) => botsApi.create(data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['bots'] }),
  });
}

export function useUpdateBot() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: any }) => botsApi.update(id, data),
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ['bots'] });
      qc.invalidateQueries({ queryKey: ['bot', id] });
      qc.invalidateQueries({ queryKey: ['bot-versions', id] });
    },
  });
}

export function useToggleBot() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, enabled, confirmDeletes }: { id: number; enabled: boolean; confirmDeletes?: boolean }) =>
      enabled ? botsApi.enable(id, confirmDeletes) : botsApi.disable(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['bots'] }),
  });
}
