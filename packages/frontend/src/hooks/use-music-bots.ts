import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { MusicBotSummary } from '@ts6/common';
import { musicBotsApi } from '../api/music.api';
import { toastError } from '../lib/toast-error';
import { toast } from 'sonner';
import i18n from '../lib/i18n';
import { errorReason } from '../lib/ts-errors';
import { isMusicBotOnServer } from '../lib/server-scope';
import { useServerStore } from '../stores/server.store';
import { useAllServers, useVirtualServers } from './use-servers';

export function useMusicBots() {
  return useQuery({
    queryKey: ['music-bots'],
    queryFn: musicBotsApi.list,
    // Bots change state on their own (boot, a dropped connection, automatic
    // retries): follow closely while one is connecting or about to retry,
    // and look now and then otherwise.
    refetchInterval: (query) => {
      const bots = query.state.data as MusicBotSummary[] | undefined;
      const busy = bots?.some((b) => b.status === 'starting' || b.connection?.phase === 'connecting' || b.connection?.phase === 'retrying');
      return busy ? 3000 : 15000;
    },
  });
}

/** The music bots of the server chosen in the header, or of all servers (#653). `elsewhere`: there are bots, but none here. `error` only without a list. */
export function useMusicBotsInScope() {
  const { data, isLoading, error } = useMusicBots();
  const all = useAllServers();
  const { selectedConfigId, selectedSid } = useServerStore();
  const { data: virtualServers } = useVirtualServers();
  const allBots: MusicBotSummary[] = Array.isArray(data) ? data : [];
  const bots = all ? allBots
    : allBots.filter((b) => isMusicBotOnServer(b, selectedConfigId, selectedSid, Array.isArray(virtualServers) ? virtualServers : []));
  return { bots, all, isLoading, loaded: !!data, error: data ? null : error, elsewhere: bots.length === 0 && allBots.length > 0 };
}

/** Where a new music bot goes: the chosen server, or with all servers the one picked in the dialog (`pick`), which starts at the last single one. */
export function useNewBotTarget() {
  const pick = useAllServers();
  const { selectedConfigId, selectedSid } = useServerStore();
  const { data: virtualServers } = useVirtualServers();
  const own = (Array.isArray(virtualServers) ? virtualServers : []).find((v: any) => Number(v.virtualserver_id) === Number(selectedSid));
  /** The form fields for a connection; only the chosen one's voice port is known here. */
  const on = (serverConfigId: string) => ({
    serverConfigId,
    voicePort: (serverConfigId === String(selectedConfigId) && Number(own?.virtualserver_port)) || 9987,
  });
  return { pick, on, start: on(String(selectedConfigId ?? '')) };
}

export function useMusicBot(id: number | null) {
  return useQuery({
    queryKey: ['music-bot', id],
    queryFn: () => musicBotsApi.get(id!),
    enabled: !!id,
  });
}

/** The dialog tells it, also once it is closed: without this query-client.ts would tell it a second time. */
const toldByDialog = () => undefined;

export function useCreateMusicBot() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: any) => musicBotsApi.create(data),
    onError: toldByDialog,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['music-bots'] }),
  });
}

export function useDuplicateMusicBot() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: { name: string; serverConfigId: number; voicePort: number } }) => musicBotsApi.duplicate(id, data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['music-bots'] }),
  });
}

export function useUpdateMusicBot() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: any }) => musicBotsApi.update(id, data),
    onError: toldByDialog,
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ['music-bots'] });
      qc.invalidateQueries({ queryKey: ['music-bot', id] });
    },
  });
}

export function useDeleteMusicBot() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => musicBotsApi.delete(id),
    onError: toastError,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['music-bots'] }),
  });
}

export function useStartMusicBot() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => musicBotsApi.start(id),
    // Also after a failed start: the bot is now retrying (or has given up), and
    // the card has to show that, not the state from before the click.
    onSettled: () => qc.invalidateQueries({ queryKey: ['music-bots'] }),
  });
}

export function useStopMusicBot() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => musicBotsApi.stop(id),
    onError: toastError,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['music-bots'] }),
  });
}

export function useDescriptionPlaceholders() {
  return useQuery({
    queryKey: ['music-bot-description-placeholders'],
    queryFn: musicBotsApi.descriptionPlaceholders,
    staleTime: Infinity,
  });
}

// Said by the hooks, not by the caller: the dialog is closed by then, and the page may be left before the answer comes
const avatarFailed = (err: unknown) => { toast.error(i18n.t('pages.musicBots.botsTab.avatarFailed'), { description: errorReason(err, i18n.t) }); };

export function useUploadBotAvatar() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, file }: { id: number; file: File }) => musicBotsApi.uploadAvatar(id, file),
    onError: avatarFailed,
    onSuccess: (r: { warning?: string }, { id }) => {
      if (r?.warning) toast.warning(r.warning);
      qc.invalidateQueries({ queryKey: ['music-bots'] });
      qc.invalidateQueries({ queryKey: ['music-bot', id] });
    },
  });
}

export function useDeleteBotAvatar() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => musicBotsApi.deleteAvatar(id),
    onError: avatarFailed,
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ['music-bots'] });
      qc.invalidateQueries({ queryKey: ['music-bot', id] });
    },
  });
}

export function useRestartMusicBot() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => musicBotsApi.restart(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['music-bots'] }),
  });
}

export function useMusicBotState(id: number | null) {
  return useQuery({
    queryKey: ['music-bot-state', id],
    queryFn: () => musicBotsApi.state(id!),
    enabled: !!id,
    refetchInterval: 2000,
  });
}

export function usePlaySong() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ botId, songId }: { botId: number; songId: number }) =>
      musicBotsApi.play(botId, songId),
    onSuccess: (_, { botId }) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

export function usePlayUrl() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ botId, url, mode }: { botId: number; url: string; mode?: 'now' | 'queue' }) =>
      musicBotsApi.playUrl(botId, url, mode),
    onSuccess: (_, { botId }) => {
      qc.invalidateQueries({ queryKey: ['music-bot-state', botId] });
      qc.invalidateQueries({ queryKey: ['music-bot-queue', botId] });
      // The track moved to the top of the request history.
      qc.invalidateQueries({ queryKey: ['music-requests'] });
    },
  });
}

export function usePausePlayback() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (botId: number) => musicBotsApi.pause(botId),
    onError: toastError,
    onSuccess: (_, botId) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

export function useResumePlayback() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (botId: number) => musicBotsApi.resume(botId),
    onError: toastError,
    onSuccess: (_, botId) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

export function useStopPlayback() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (botId: number) => musicBotsApi.stopPlayback(botId),
    onError: toastError,
    onSuccess: (_, botId) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

export function useSkipTrack() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (botId: number) => musicBotsApi.skip(botId),
    onError: toastError,
    onSuccess: (_, botId) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

export function usePreviousTrack() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (botId: number) => musicBotsApi.previous(botId),
    onError: toastError,
    onSuccess: (_, botId) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

export function useSeek() {
  return useMutation({
    mutationFn: ({ botId, seconds }: { botId: number; seconds: number }) =>
      musicBotsApi.seek(botId, seconds),
    onError: toastError,
  });
}

export function useSetVolume() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ botId, volume }: { botId: number; volume: number }) =>
      musicBotsApi.volume(botId, volume),
    onError: toastError,
    onSuccess: (_, { botId }) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

export function useEnqueue() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ botId, songId }: { botId: number; songId: number }) =>
      musicBotsApi.enqueue(botId, songId),
    onSuccess: (_, { botId }) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

export function useLoadPlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ botId, playlistId, clearFirst }: { botId: number; playlistId: number; clearFirst?: boolean }) =>
      musicBotsApi.loadPlaylist(botId, playlistId, clearFirst),
    onSuccess: (_, { botId }) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

export function useRemoveFromQueue() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ botId, index }: { botId: number; index: number }) =>
      musicBotsApi.removeFromQueue(botId, index),
    onError: toastError,
    onSuccess: (_, { botId }) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

export function useClearQueue() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (botId: number) => musicBotsApi.clearQueue(botId),
    onError: toastError,
    onSuccess: (_, botId) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

export function useSetShuffle() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ botId, enabled }: { botId: number; enabled: boolean }) =>
      musicBotsApi.shuffle(botId, enabled),
    onError: toastError,
    onSuccess: (_, { botId }) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

export function useSetRepeat() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ botId, mode }: { botId: number; mode: string }) =>
      musicBotsApi.repeat(botId, mode),
    onError: toastError,
    onSuccess: (_, { botId }) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

export function usePlayFromQueue() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ botId, index }: { botId: number; index: number }) =>
      musicBotsApi.playFromQueue(botId, index),
    onError: toastError,
    onSuccess: (_, { botId }) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

export function useMoveQueueItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ botId, from, to }: { botId: number; from: number; to: number }) =>
      musicBotsApi.moveQueueItem(botId, from, to),
    onError: toastError,
    onSuccess: (_, { botId }) => qc.invalidateQueries({ queryKey: ['music-bot-state', botId] }),
  });
}

// === Video Streaming Hooks ===

export function useVideoStreamStatus(botId: number | null) {
  return useQuery({
    queryKey: ['video-stream-status', botId],
    queryFn: () => musicBotsApi.streamStatus(botId!),
    enabled: !!botId,
    refetchInterval: 2000,
  });
}

export function useStartVideoStream() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      botId,
      source,
      preset,
      framerate,
      bitrate,
    }: {
      botId: number;
      source: string;
      preset?: string;
      framerate?: number;
      bitrate?: string;
    }) => musicBotsApi.startStream(botId, source, preset, framerate, bitrate),
    onSuccess: (_, { botId }) => {
      qc.invalidateQueries({ queryKey: ['video-stream-status', botId] });
      qc.invalidateQueries({ queryKey: ['music-bot-state', botId] });
    },
  });
}

export function useStopVideoStream() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (botId: number) => musicBotsApi.stopStream(botId),
    onSuccess: (_, botId) => {
      qc.invalidateQueries({ queryKey: ['video-stream-status', botId] });
      qc.invalidateQueries({ queryKey: ['music-bot-state', botId] });
    },
  });
}

export function useSetStreamSource() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ botId, source }: { botId: number; source: string }) =>
      musicBotsApi.setStreamSource(botId, source),
    onSuccess: (_, { botId }) => qc.invalidateQueries({ queryKey: ['video-stream-status', botId] }),
  });
}

export function useQueueVideo() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ botId, source, title }: { botId: number; source: string; title?: string }) =>
      musicBotsApi.queueStreamVideo(botId, source, title),
    onSuccess: (_, { botId }) => qc.invalidateQueries({ queryKey: ['video-stream-status', botId] }),
  });
}

export function useDequeueVideo() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ botId, itemId }: { botId: number; itemId: string }) =>
      musicBotsApi.dequeueStreamVideo(botId, itemId),
    onError: toastError,
    onSuccess: (_, { botId }) => qc.invalidateQueries({ queryKey: ['video-stream-status', botId] }),
  });
}

export function useSkipVideo() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (botId: number) => musicBotsApi.skipStreamVideo(botId),
    onError: toastError,
    onSuccess: (_, botId) => {
      qc.invalidateQueries({ queryKey: ['video-stream-status', botId] });
      qc.invalidateQueries({ queryKey: ['music-bot-state', botId] });
    },
  });
}

export function useKickVideoViewer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ botId, clid }: { botId: number; clid: number }) =>
      musicBotsApi.kickViewer(botId, clid),
    onError: toastError,
    onSuccess: (_, { botId }) => qc.invalidateQueries({ queryKey: ['video-stream-status', botId] }),
  });
}
