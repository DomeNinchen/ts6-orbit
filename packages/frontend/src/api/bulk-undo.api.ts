import type { BulkResult, BulkUndoEntry } from '@ts6/common';
import api from './client';

/** Which bulk action to take back, and where it ran (the change log shows those of every server). */
export interface BulkUndoRef { configId: number; sid: number; id: number }

const base = (configId: number, sid: number) => `/servers/${configId}/vs/${sid}/bulk-undo`;

export const bulkUndoApi = {
  /** The caller's own bulk actions of the last 24 hours. */
  list: (configId: number, sid: number): Promise<BulkUndoEntry[]> =>
    api.get(base(configId, sid)).then((r) => r.data),
  /** dryRun: only what would happen. */
  run: ({ configId, sid, id }: BulkUndoRef, dryRun = false): Promise<BulkResult> =>
    api.post(`${base(configId, sid)}/${id}`, { dryRun }).then((r) => r.data),
};
