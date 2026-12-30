import { LIBRARY_PATHS } from '@ts6/common';
import type { BulkResult, LibrarySaveRequest, PackageComposition, PackageSaveRequest, PackageSaveResult, PackageSource, SnapshotObjectKind } from '@ts6/common';
import type { LibraryTemplate } from './bots.api';
import api from './client';

/** Server groups, channel groups and channels in the template library (#714). */
export const objectLibraryApi = {
  list: (kind: SnapshotObjectKind): Promise<LibraryTemplate[]> => api.get(`/user-templates/${LIBRARY_PATHS[kind]}`).then((r) => r.data),
  get: (kind: SnapshotObjectKind, id: number): Promise<LibraryTemplate & { file: string }> => api.get(`/user-templates/${LIBRARY_PATHS[kind]}/${id}`).then((r) => r.data),
  save: (kind: SnapshotObjectKind, data: LibrarySaveRequest): Promise<BulkResult> => api.post(`/user-templates/${LIBRARY_PATHS[kind]}`, data).then((r) => r.data),
  delete: (kind: SnapshotObjectKind, id: number) => api.delete(`/user-templates/${LIBRARY_PATHS[kind]}/${id}`),
};

/** Packages of library entries (#714), admin only. With pictures of music bots one can have several MB. */
export const packagesApi = {
  list: (): Promise<LibraryTemplate[]> => api.get('/user-templates/packages').then((r) => r.data),
  get: (id: number): Promise<LibraryTemplate & { file: string }> => api.get(`/user-templates/packages/${id}`, { timeout: 120000 }).then((r) => r.data),
  create: (data: PackageSaveRequest): Promise<PackageSaveResult> => api.post('/user-templates/packages', data, { timeout: 120000 }).then((r) => r.data),
  update: (id: number, data: PackageSaveRequest): Promise<PackageSaveResult> => api.put(`/user-templates/packages/${id}`, data).then((r) => r.data),
  delete: (id: number) => api.delete(`/user-templates/packages/${id}`),
  /** What a deploy would consist of; saves nothing. */
  compose: (source: PackageSource): Promise<PackageComposition> => api.post('/user-templates/packages/compose', source, { timeout: 120000 }).then((r) => r.data),
};
