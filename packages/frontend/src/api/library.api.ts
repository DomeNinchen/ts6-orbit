import { LIBRARY_PATHS } from '@ts6/common';
import type { BulkResult, LibrarySaveRequest, SnapshotObjectKind } from '@ts6/common';
import type { LibraryTemplate } from './bots.api';
import api from './client';

/** Server groups, channel groups and channels in the template library (#714). */
export const objectLibraryApi = {
  list: (kind: SnapshotObjectKind): Promise<LibraryTemplate[]> => api.get(`/user-templates/${LIBRARY_PATHS[kind]}`).then((r) => r.data),
  get: (kind: SnapshotObjectKind, id: number): Promise<LibraryTemplate & { file: string }> => api.get(`/user-templates/${LIBRARY_PATHS[kind]}/${id}`).then((r) => r.data),
  save: (kind: SnapshotObjectKind, data: LibrarySaveRequest): Promise<BulkResult> => api.post(`/user-templates/${LIBRARY_PATHS[kind]}`, data).then((r) => r.data),
  delete: (kind: SnapshotObjectKind, id: number) => api.delete(`/user-templates/${LIBRARY_PATHS[kind]}/${id}`),
};
