import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { MUSIC_UPLOAD_MAX_MB } from '@ts6/common';
import { musicLibraryApi } from '../api/music.api';
import i18n from '../lib/i18n';
import { toastError } from '../lib/toast-error';
import { errorReason } from '../lib/ts-errors';

export function useSongs(configId: number | null, mediaType?: 'audio' | 'video') {
  return useQuery({
    queryKey: ['songs', configId, mediaType],
    queryFn: () => musicLibraryApi.songs(configId!, mediaType),
    enabled: !!configId,
  });
}

export const songTooLarge = (name: string) => { toast.error(i18n.t('pages.musicBots.libraryTab.uploadFileTooLarge', { name, limit: MUSIC_UPLOAD_MAX_MB })); };

/** Says itself how each file went: given to `mutate`, only the last of several files would report, and none after a server switch. */
export function useUploadSong() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ configId, formData }: { configId: number; formData: FormData; name: string }) =>
      musicLibraryApi.upload(configId, formData),
    onError: (err: any, { name }) => {
      if (err?.response?.status === 413) songTooLarge(name);
      else toast.error(i18n.t('pages.musicBots.libraryTab.uploadFileFailed', { name }), { description: errorReason(err, i18n.t) });
    },
    onSuccess: (_, { configId, name }) => {
      toast.success(i18n.t('pages.musicBots.libraryTab.uploadedFile', { name }));
      return qc.invalidateQueries({ queryKey: ['songs', configId] });
    },
  });
}

export function useDeleteSong() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ configId, songId }: { configId: number; songId: number }) =>
      musicLibraryApi.deleteSong(configId, songId),
    onError: toastError,
    onSuccess: (_, { configId }) => qc.invalidateQueries({ queryKey: ['songs', configId] }),
  });
}

export function useYouTubeSearch() {
  return useMutation({
    mutationFn: ({ configId, query }: { configId: number; query: string }) =>
      musicLibraryApi.youtubeSearch(configId, query),
  });
}

export function useYouTubeDownload() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ configId, url }: { configId: number; url: string }) =>
      musicLibraryApi.youtubeDownload(configId, url),
    onSuccess: (_, { configId }) => qc.invalidateQueries({ queryKey: ['songs', configId] }),
  });
}

export function useYouTubeInfo() {
  return useMutation({
    mutationFn: ({ configId, url }: { configId: number; url: string }) =>
      musicLibraryApi.youtubeInfo(configId, url),
  });
}

export function useYouTubeDownloadBatch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ configId, urls }: { configId: number; urls: string[] }) =>
      musicLibraryApi.youtubeDownloadBatch(configId, urls),
    onSuccess: (_, { configId }) => qc.invalidateQueries({ queryKey: ['songs', configId] }),
  });
}

export function useScanMusicLibrary() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (configId: number) => musicLibraryApi.scan(configId),
    onSuccess: (_, configId) => qc.invalidateQueries({ queryKey: ['songs', configId] }),
  });
}
