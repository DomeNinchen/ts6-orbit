import api from './client';

/** Whose picture: the signed-in user's own, or as an admin that of any account. */
export type AvatarOwner = 'own' | number;

// The client gives up after 15 seconds, which is too short for 1 MB on a slow line.
const timeout = 0;

const path = (owner: AvatarOwner) => (owner === 'own' ? '/auth/avatar' : `/users/${owner}/avatar`);

export const userAvatarsApi = {
  // A blob, not an <img src>: only the axios instance carries the Authorization header the route wants.
  image: (userId: number, version: number): Promise<Blob> =>
    api.get(`/user-avatars/${userId}/${version}`, { responseType: 'blob', timeout }).then((r) => r.data),
  upload: (owner: AvatarOwner, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return api.put(path(owner), form, { headers: { 'Content-Type': 'multipart/form-data' }, timeout });
  },
  remove: (owner: AvatarOwner) => api.delete(path(owner)),
};
