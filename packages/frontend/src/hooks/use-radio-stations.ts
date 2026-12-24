import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { radioStationsApi, radioLibraryApi, musicBotsApi } from '../api/music.api';
import type { RadioLibraryEntry } from '@ts6/common';
import { toastError } from '../lib/toast-error';

export function useRadioStations(configId: number | null) {
  return useQuery({
    queryKey: ['radio-stations', configId],
    queryFn: () => radioStationsApi.list(configId!),
    enabled: !!configId,
  });
}

export function useCreateRadioStation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ configId, data }: { configId: number; data: { name: string; url: string; genre?: string } }) =>
      radioStationsApi.create(configId, data),
    onSuccess: (_, { configId }) => {
      qc.invalidateQueries({ queryKey: ['radio-stations', configId] });
      // An own station added on a server goes into the library too
      qc.invalidateQueries({ queryKey: ['radio-library'] });
    },
  });
}

export function useDeleteRadioStation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ configId, id }: { configId: number; id: number }) =>
      radioStationsApi.delete(configId, id),
    onError: toastError,
    onSuccess: (_, { configId }) => qc.invalidateQueries({ queryKey: ['radio-stations', configId] }),
  });
}

// === Shared library (#553) ===

export function useRadioLibrary(enabled: boolean) {
  return useQuery<RadioLibraryEntry[]>({ queryKey: ['radio-library'], queryFn: radioLibraryApi.list, enabled });
}

function useLibraryMutation<T>(fn: (v: T) => Promise<unknown>, onError?: (err: unknown) => void) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onError, onSuccess: () => qc.invalidateQueries({ queryKey: ['radio-library'] }) });
}

/** Creates an own station, or edits it when an id is given. */
export function useSaveLibraryStation() {
  return useLibraryMutation(({ id, data }: { id: number | null; data: { name: string; url: string; genre?: string } }) =>
    id === null ? radioLibraryApi.create(data) : radioLibraryApi.update(id, data));
}

export function useDeleteLibraryStation() {
  return useLibraryMutation((id: number) => radioLibraryApi.delete(id), toastError);
}

export function useSetRadioPresetHidden() {
  return useLibraryMutation(({ url, hidden }: { url: string; hidden: boolean }) => radioLibraryApi.setHidden(url, hidden), toastError);
}

export function usePlayRadio() {
  return useMutation({
    mutationFn: ({ botId, stationId }: { botId: number; stationId: number }) =>
      musicBotsApi.playRadio(botId, stationId),
  });
}
