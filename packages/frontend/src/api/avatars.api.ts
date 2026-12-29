import api from './client';
import type { ClientAvatar } from '@ts6/common';

const base = (configId: number, sid: number) => `/servers/${configId}/vs/${sid}/avatars`;

export const avatarsApi = {
  list: (configId: number, sid: number): Promise<ClientAvatar[]> => api.get(base(configId, sid)).then((r) => r.data),
  // As a blob, because an <img> tag cannot send the login the API asks for
  image: (configId: number, sid: number, avatar: ClientAvatar): Promise<Blob> =>
    api.get(`${base(configId, sid)}/${avatar.hash}/image`, { params: { v: avatar.modified }, responseType: 'blob', timeout: 60_000 }).then((r) => r.data),
  delete: (configId: number, sid: number, cldbid: number) => api.delete(`${base(configId, sid)}/${cldbid}`).then((r) => r.data),
};
