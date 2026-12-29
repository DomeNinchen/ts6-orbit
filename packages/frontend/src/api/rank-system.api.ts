import type {
  RankAdjustBody, RankAdjustResult, RankAdjustmentEntry, RankDataExport, RankDataImportBody, RankDataImportPreview, RankDataImportResult, RankFlowImportPreview, RankFlowImportResult, RankMembersPage, RankSettings, RankSystemView,
} from '@ts6/common';
import api from './client';

const base = (configId: number, sid: number) => `/servers/${configId}/vs/${sid}/ranks`;

export const rankSystemApi = {
  view: (configId: number, sid: number) => api.get(base(configId, sid)).then((r) => r.data as RankSystemView),
  save: (configId: number, sid: number, body: { enabled: boolean; settings: RankSettings }) =>
    api.put(base(configId, sid), body).then((r) => r.data as RankSystemView),
  importPreview: (configId: number, sid: number) => api.get(`${base(configId, sid)}/flow-import`).then((r) => r.data as RankFlowImportPreview),
  importRun: (configId: number, sid: number) => api.post(`${base(configId, sid)}/flow-import`).then((r) => r.data as RankFlowImportResult),
  members: (configId: number, sid: number, params: { page: number; pageSize: number; search: string }) =>
    api.get(`${base(configId, sid)}/members`, { params }).then((r) => r.data as RankMembersPage),
  history: (configId: number, sid: number, cldbid: number) =>
    api.get(`${base(configId, sid)}/members/${cldbid}/history`).then((r) => r.data as RankAdjustmentEntry[]),
  adjust: (configId: number, sid: number, cldbid: number, body: RankAdjustBody) =>
    api.post(`${base(configId, sid)}/members/${cldbid}/adjust`, body).then((r) => r.data as RankAdjustResult),
  exportData: (configId: number, sid: number) => api.get(`${base(configId, sid)}/export`, { timeout: 60_000 }).then((r) => r.data as RankDataExport),
  importDataPreview: (configId: number, sid: number, body: RankDataImportBody) =>
    api.post(`${base(configId, sid)}/import/preview`, body, { timeout: 60_000 }).then((r) => r.data as RankDataImportPreview),
  importData: (configId: number, sid: number, body: RankDataImportBody) =>
    api.post(`${base(configId, sid)}/import`, body, { timeout: 60_000 }).then((r) => r.data as RankDataImportResult),
};
