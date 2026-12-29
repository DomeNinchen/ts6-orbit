import api from './client';
import type { LibraryTemplate } from './bots.api';
import type { IdentityRaiseStatus, MusicBlockEntryInfo, MusicBlockKind } from '@ts6/common';

// === Music Bot API ===

/** What `play-url` did: started the track, or lined it up behind what was playing. */
export interface UrlPlaybackResult {
  success: boolean;
  queued: boolean;
  position: number;
  queueItem: { title: string; artist?: string };
}

/** One entry in a bot's video stream queue - mirrors the backend's own type. */
export interface VideoQueueItem {
  id: string;
  source: string;
  title: string;
  requestedBy?: string;
}

export const musicBotsApi = {
  list: () => api.get('/music-bots').then((r) => r.data),
  get: (id: number) => api.get(`/music-bots/${id}`).then((r) => r.data),
  // A new bot generates its identity first, which can take longer than the client's default 15 s.
  create: (data: any) => api.post('/music-bots', data, { timeout: 120000 }).then((r) => r.data),
  duplicate: (id: number, data: { name: string; serverConfigId: number; voicePort: number }) =>
    api.post<{ id: number; defaultChannelCleared: boolean; passwordsCleared: boolean }>(`/music-bots/${id}/duplicate`, data, { timeout: 120000 }).then((r) => r.data),
  /** Template library (#556): settings + avatar + autoplay station of a bot, for the whole instance. */
  templates: (): Promise<LibraryTemplate[]> => api.get('/music-bots/templates').then((r) => r.data),
  saveTemplate: (data: { botId: number; name: string; description?: string; replaceId?: number }): Promise<LibraryTemplate> =>
    api.post('/music-bots/templates', data).then((r) => r.data),
  deployTemplate: (id: number, data: { name: string; serverConfigId: number; voicePort: number }): Promise<{ id: number }> =>
    api.post(`/music-bots/templates/${id}/deploy`, data, { timeout: 120000 }).then((r) => r.data),
  deleteTemplate: (id: number) => api.delete(`/music-bots/templates/${id}`),
  update: (id: number, data: any) => api.put(`/music-bots/${id}`, data).then((r) => r.data),
  delete: (id: number) => api.delete(`/music-bots/${id}`),
  start: (id: number) => api.post(`/music-bots/${id}/start`).then((r) => r.data),
  stop: (id: number) => api.post(`/music-bots/${id}/stop`).then((r) => r.data),
  restart: (id: number) => api.post(`/music-bots/${id}/restart`).then((r) => r.data),

  // Identity (#552): the key only ever goes to the backend; only unique ID and level come back
  replaceIdentity: (id: number, identity: string) =>
    api.put(`/music-bots/${id}/identity`, { identity }).then((r) => r.data as { uid: string; securityLevel: number }),
  identityRaise: (id: number) => api.get(`/music-bots/${id}/identity/raise`).then((r) => r.data as IdentityRaiseStatus),
  startIdentityRaise: (id: number, targetLevel: number) =>
    api.post(`/music-bots/${id}/identity/raise`, { targetLevel }).then((r) => r.data as IdentityRaiseStatus),
  cancelIdentityRaise: (id: number) => api.delete(`/music-bots/${id}/identity/raise`).then((r) => r.data as IdentityRaiseStatus),

  // Playback
  playRadio: (id: number, stationId: number) => api.post(`/music-bots/${id}/play-radio`, { stationId }).then((r) => r.data),
  play: (id: number, songId: number) => api.post(`/music-bots/${id}/play`, { songId }).then((r) => r.data),
  playUrl: (id: number, url: string, mode: 'now' | 'queue' = 'now') =>
    api.post(`/music-bots/${id}/play-url`, { url, mode }).then((r) => r.data as UrlPlaybackResult),
  pause: (id: number) => api.post(`/music-bots/${id}/pause`).then((r) => r.data),
  resume: (id: number) => api.post(`/music-bots/${id}/resume`).then((r) => r.data),
  stopPlayback: (id: number) => api.post(`/music-bots/${id}/stop-playback`).then((r) => r.data),
  skip: (id: number) => api.post(`/music-bots/${id}/skip`).then((r) => r.data),
  previous: (id: number) => api.post(`/music-bots/${id}/previous`).then((r) => r.data),
  seek: (id: number, seconds: number) => api.post(`/music-bots/${id}/seek`, { seconds }).then((r) => r.data),
  volume: (id: number, volume: number) => api.post(`/music-bots/${id}/volume`, { volume }).then((r) => r.data),
  state: (id: number) => api.get(`/music-bots/${id}/state`).then((r) => r.data),

  // Queue
  queue: (id: number) => api.get(`/music-bots/${id}/queue`).then((r) => r.data),
  enqueue: (id: number, songId: number) => api.post(`/music-bots/${id}/queue`, { songId }).then((r) => r.data),
  loadPlaylist: (id: number, playlistId: number, clearFirst?: boolean) =>
    api.post(`/music-bots/${id}/queue/playlist`, { playlistId, clearFirst }).then((r) => r.data),
  removeFromQueue: (id: number, index: number) => api.delete(`/music-bots/${id}/queue/${index}`).then((r) => r.data),
  clearQueue: (id: number) => api.delete(`/music-bots/${id}/queue`).then((r) => r.data),
  shuffle: (id: number, enabled: boolean) => api.post(`/music-bots/${id}/queue/shuffle`, { enabled }).then((r) => r.data),
  repeat: (id: number, mode: string) => api.post(`/music-bots/${id}/queue/repeat`, { mode }).then((r) => r.data),
  playFromQueue: (id: number, index: number) => api.post(`/music-bots/${id}/queue/${index}/play`).then((r) => r.data),
  moveQueueItem: (id: number, from: number, to: number) => api.put(`/music-bots/${id}/queue/move`, { from, to }).then((r) => r.data),
  playerWidgetToken: (id: number) => api.get(`/music-bots/${id}/player-widget-token`).then((r) => r.data),

  // Video Streaming
  // start/source both await a full video download server-side before responding
  // (can run well past the client's default 15s timeout), so they get a longer,
  // bounded one of their own instead of the global default.
  startStream: (id: number, source: string, preset?: string, framerate?: number, bitrate?: string) =>
    api.post(`/music-bots/${id}/stream/start`, { source, preset, framerate, bitrate }, { timeout: 120000 }).then((r) => r.data),
  stopStream: (id: number) => api.post(`/music-bots/${id}/stream/stop`).then((r) => r.data),
  setStreamSource: (id: number, source: string) =>
    api.post(`/music-bots/${id}/stream/source`, { source }, { timeout: 120000 }).then((r) => r.data),
  streamStatus: (id: number) => api.get(`/music-bots/${id}/stream/status`).then((r) => r.data),
  // Queueing only records the URL - the download happens when its turn comes,
  // so this one doesn't need the long timeout that start/source do.
  queueStreamVideo: (id: number, source: string, title?: string) =>
    api.post(`/music-bots/${id}/stream/queue`, { source, title }).then((r) => r.data),
  dequeueStreamVideo: (id: number, itemId: string) =>
    api.delete(`/music-bots/${id}/stream/queue/${itemId}`).then((r) => r.data),
  skipStreamVideo: (id: number) =>
    api.post(`/music-bots/${id}/stream/skip`, {}, { timeout: 120000 }).then((r) => r.data),
  kickViewer: (id: number, clid: number) => api.delete(`/music-bots/${id}/stream/viewer/${clid}`).then((r) => r.data),
  webrtcOffer: (id: number) => api.post(`/music-bots/${id}/stream/webrtc/offer`).then((r) => r.data),
  webrtcAnswer: (id: number, sdp: string) =>
    api.post(`/music-bots/${id}/stream/webrtc/answer`, { sdp }).then((r) => r.data),
  webrtcIce: (id: number, candidate: string, sdpMid: string, sdpMLineIndex: number) =>
    api.post(`/music-bots/${id}/stream/webrtc/ice`, { candidate, sdpMid, sdpMLineIndex }).then((r) => r.data),

  // Identity: avatar + description template
  loudnessStatus: (): Promise<{ running: boolean; done: number; total: number }> =>
    api.get('/music-bots/loudness-status').then((r) => r.data),
  descriptionPlaceholders: (): Promise<Array<{ key: string; description: string }>> =>
    api.get('/music-bots/description-placeholders').then((r) => r.data),
  uploadAvatar: (id: number, file: File) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post(`/music-bots/${id}/avatar`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }).then((r) => r.data);
  },
  deleteAvatar: (id: number) => api.delete(`/music-bots/${id}/avatar`).then((r) => r.data),
  // The route requires admin auth, so a plain <img src> won't carry the
  // Authorization header - fetch as a blob and use an object URL instead.
  avatarBlob: (id: number) => api.get(`/music-bots/${id}/avatar`, { responseType: 'blob' }).then((r) => r.data as Blob),
};

// === Music Library API ===

export const musicLibraryApi = {
  songs: (configId: number, mediaType?: 'audio' | 'video') =>
    api.get(`/servers/${configId}/music-library/songs`, { params: mediaType ? { mediaType } : undefined }).then((r) => r.data),
  upload: (configId: number, formData: FormData) =>
    api.post(`/servers/${configId}/music-library/upload`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      // No client-side timeout: a large video on a slow line takes long; the backend allows up to an hour.
      timeout: 0,
    }).then((r) => r.data),
  deleteSong: (configId: number, songId: number) =>
    api.delete(`/servers/${configId}/music-library/songs/${songId}`).then((r) => r.data),
  youtubeSearch: (configId: number, query: string) =>
    api.post(`/servers/${configId}/music-library/youtube/search`, { query }).then((r) => r.data),
  youtubeDownload: (configId: number, url: string) =>
    api.post(`/servers/${configId}/music-library/youtube/download`, { url }).then((r) => r.data),
  youtubeInfo: (configId: number, url: string) =>
    api.post(`/servers/${configId}/music-library/youtube/info`, { url }).then((r) => r.data),
  youtubeDownloadBatch: (configId: number, urls: string[]) =>
    api.post(`/servers/${configId}/music-library/youtube/download-batch`, { urls }, { timeout: 600000 }).then((r) => r.data),
  scan: (configId: number): Promise<{ added: number; skipped: number; healed: number }> =>
    api.post(`/servers/${configId}/music-library/scan`).then((r) => r.data),
};

// === Radio Station API ===

export const radioStationsApi = {
  list: (configId: number) => api.get(`/servers/${configId}/radio-stations`).then((r) => r.data),

  create: (configId: number, data: { name: string; url: string; genre?: string }) =>
    api.post(`/servers/${configId}/radio-stations`, data).then((r) => r.data),
  delete: (configId: number, id: number) =>
    api.delete(`/servers/${configId}/radio-stations/${id}`).then((r) => r.data),
};

// The shared station library (#553): built-in + own stations, the same for every server
type LibraryStationData = { name: string; url: string; genre?: string };
export const radioLibraryApi = {
  list: () => api.get('/radio-library').then((r) => r.data),
  create: (data: LibraryStationData) => api.post('/radio-library', data).then((r) => r.data),
  update: (id: number, data: LibraryStationData) => api.put(`/radio-library/${id}`, data).then((r) => r.data),
  delete: (id: number) => api.delete(`/radio-library/${id}`).then((r) => r.data),
  setHidden: (url: string, hidden: boolean) => api.put('/radio-library/hidden', { url, hidden }).then((r) => r.data),
};

// === Blocklist of a connection (#704) ===

export const musicBlocklistApi = {
  list: (configId: number) => api.get<MusicBlockEntryInfo[]>(`/servers/${configId}/music-blocklist`).then((r) => r.data),
  add: (configId: number, kind: MusicBlockKind, value: string) =>
    api.post<MusicBlockEntryInfo>(`/servers/${configId}/music-blocklist`, { kind, value }).then((r) => r.data),
  remove: (configId: number, id: number) => api.delete(`/servers/${configId}/music-blocklist/${id}`),
};

// === Playlist API ===

export const playlistsApi = {
  list: (musicBotId?: number) =>
    api.get('/playlists', { params: musicBotId ? { musicBotId } : undefined }).then((r) => r.data),
  get: (id: number) => api.get(`/playlists/${id}`).then((r) => r.data),
  create: (data: { name: string; musicBotId?: number }) => api.post('/playlists', data).then((r) => r.data),
  update: (id: number, data: any) => api.put(`/playlists/${id}`, data).then((r) => r.data),
  delete: (id: number) => api.delete(`/playlists/${id}`),
  addSong: (id: number, songId: number) => api.post(`/playlists/${id}/songs`, { songId }).then((r) => r.data),
  removeSong: (id: number, songId: number) => api.delete(`/playlists/${id}/songs/${songId}`).then((r) => r.data),
  reorder: (id: number, songIds: number[]) => api.put(`/playlists/${id}/songs/reorder`, { songIds }).then((r) => r.data),
};
