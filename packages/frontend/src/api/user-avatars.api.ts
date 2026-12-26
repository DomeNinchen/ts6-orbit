import api from './client';

/** Whose picture: the signed-in user's own, or as an admin that of any account. */
export type AvatarOwner = 'own' | number;

const path = (owner: AvatarOwner) => (owner === 'own' ? '/auth/avatar' : `/users/${owner}/avatar`);

export const userAvatarsApi = {
  // A blob, not an <img src>: only the axios instance carries the Authorization header the route wants.
  image: (userId: number, version: number): Promise<Blob> =>
    api.get(`/user-avatars/${userId}/${version}`, { responseType: 'blob' }).then((r) => r.data),
  upload: (owner: AvatarOwner, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return api.put(path(owner), form, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 0 }); // 1 MB takes longer than the default on a slow line
  },
  remove: (owner: AvatarOwner) => api.delete(path(owner)),
};
