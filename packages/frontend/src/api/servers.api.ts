import api from './client';
import type { StreamDefaults, StreamDefaultsResponse } from './settings.api';
import type { ConnectionDiagnosis, DiagnosisRequest, RestoredIdEntry, ServerCleanupRequest, ServerCleanupResult, ServerMessageResult, ServerMessageTarget, ServerTemplateApplyRequest, ServerTemplateApplyResult, ServerTemplateExport, SnapshotBackupSource, SnapshotCompareRequest, SnapshotCompareResult, SnapshotMigrateRequest, SnapshotMigrateResult, SnapshotRestoreRequest, SnapshotRestoreResult, SnapshotSwitchRequest, SnapshotSwitchResult, VirtualServerDeleteResult } from '@ts6/common';

export const serversApi = {
  list: () => api.get('/servers').then((r) => r.data),
  get: (id: number) => api.get(`/servers/${id}`).then((r) => r.data),
  create: (data: any) => api.post('/servers', data).then((r) => r.data),
  update: (id: number, data: any) => api.put(`/servers/${id}`, data).then((r) => r.data),
  delete: (id: number) => api.delete(`/servers/${id}`),
  /** What this connection's music bots stream with. */
  getStreamSettings: (id: number): Promise<StreamDefaultsResponse> => api.get(`/servers/${id}/stream-settings`).then((r) => r.data),
  /** Changes only the settings it names. */
  setStreamSettings: (id: number, changes: Partial<StreamDefaults>): Promise<StreamDefaultsResponse> => api.put(`/servers/${id}/stream-settings`, changes).then((r) => r.data),
  test: (id: number) => api.post(`/servers/${id}/test`).then((r) => r.data),
  diagnose: (id: number): Promise<ConnectionDiagnosis> => api.post(`/servers/${id}/diagnose`).then((r) => r.data),
  diagnoseValues: (values: DiagnosisRequest): Promise<ConnectionDiagnosis> => api.post('/servers/diagnose', values).then((r) => r.data),
  createBotIdentity: (id: number, name: string) => api.post(`/servers/${id}/bot-identity`, { name }).then((r) => r.data),
  getIdentity: (id: number, sid?: number | null) => api.get(`/servers/${id}/identity`, { params: sid ? { sid } : {} }).then((r) => r.data),
  setIdentity: (id: number, nickname: string, sid?: number | null) => api.put(`/servers/${id}/identity`, { nickname, sid }).then((r) => r.data),
  /** One message to the named virtual servers; with `dryRun` only what would happen. */
  sendMessage: (msg: string, targets: ServerMessageTarget[], dryRun: boolean): Promise<ServerMessageResult> =>
    api.post('/servers/message', { msg, targets, dryRun }, { timeout: 120_000 }).then((r) => r.data),

  // Virtual servers
  listVirtual: (configId: number) =>
    api.get(`/servers/${configId}/virtual-servers`).then((r) => r.data),
  getVirtualInfo: (configId: number, sid: number) =>
    api.get(`/servers/${configId}/virtual-servers/${sid}/info`).then((r) => r.data),
  editVirtual: (configId: number, sid: number, data: any) =>
    api.put(`/servers/${configId}/virtual-servers/${sid}`, data).then((r) => r.data),
  createVirtual: (configId: number, data: any) =>
    api.post(`/servers/${configId}/virtual-servers`, data).then((r) => r.data),
  startVirtual: (configId: number, sid: number) =>
    api.post(`/servers/${configId}/virtual-servers/${sid}/start`).then((r) => r.data),
  stopVirtual: (configId: number, sid: number) =>
    api.post(`/servers/${configId}/virtual-servers/${sid}/stop`).then((r) => r.data),
  /** `skipBackup`: go on after the backup before it failed (R9). */
  deleteVirtual: (configId: number, sid: number, skipBackup = false): Promise<VirtualServerDeleteResult> =>
    api.delete(`/servers/${configId}/virtual-servers/${sid}`, skipBackup ? { data: { skipBackup } } : undefined).then((r) => r.data),
  createSnapshot: (configId: number, sid: number) =>
    api.post(`/servers/${configId}/virtual-servers/${sid}/snapshot`).then((r) => r.data),
  deploySnapshot: (configId: number, sid: number, data: any) =>
    api.post(`/servers/${configId}/virtual-servers/${sid}/snapshot/deploy`, data, { timeout: 120_000 }).then((r) => r.data),
  snapshotCompareSources: (configId: number, sid: number): Promise<SnapshotBackupSource[]> =>
    api.get(`/servers/${configId}/virtual-servers/${sid}/snapshot/compare-sources`).then((r) => r.data),
  compareSnapshot: (configId: number, sid: number, body: SnapshotCompareRequest): Promise<SnapshotCompareResult> =>
    api.post(`/servers/${configId}/virtual-servers/${sid}/snapshot/compare`, body, { timeout: 120_000 }).then((r) => r.data),
  restoreSnapshotGroups: (configId: number, sid: number, body: SnapshotRestoreRequest): Promise<SnapshotRestoreResult> =>
    api.post(`/servers/${configId}/virtual-servers/${sid}/snapshot/restore`, body, { timeout: 600_000 }).then((r) => r.data),
  switchSnapshotReferences: (configId: number, sid: number, body: SnapshotSwitchRequest): Promise<SnapshotSwitchResult> =>
    api.post(`/servers/${configId}/virtual-servers/${sid}/snapshot/switch-references`, body, { timeout: 120_000 }).then((r) => r.data),
  /** Everything from another server onto this one; with `dryRun` only the check. */
  migrateSnapshot: (configId: number, sid: number, body: SnapshotMigrateRequest): Promise<SnapshotMigrateResult> =>
    api.post(`/servers/${configId}/virtual-servers/${sid}/snapshot/migrate`, body, { timeout: body.dryRun ? 120_000 : 600_000 }).then((r) => r.data),
  exportTemplate: (configId: number, sid: number, server: boolean): Promise<ServerTemplateExport> =>
    api.get(`/servers/${configId}/virtual-servers/${sid}/template`, { params: server ? { server: 1 } : {}, timeout: 120_000 }).then((r) => r.data),
  applyTemplate: (configId: number, sid: number, body: ServerTemplateApplyRequest): Promise<ServerTemplateApplyResult> =>
    api.post(`/servers/${configId}/virtual-servers/${sid}/template/apply`, body, { timeout: 600_000 }).then((r) => r.data),
  /** The list with `dryRun`; without it that list is carried out. */
  cleanup: (configId: number, sid: number, body: ServerCleanupRequest): Promise<ServerCleanupResult> =>
    api.post(`/servers/${configId}/virtual-servers/${sid}/cleanup`, body, { timeout: 600_000 }).then((r) => r.data),
  restoredIds: (configId: number, sid: number): Promise<RestoredIdEntry[]> =>
    api.get(`/servers/${configId}/virtual-servers/${sid}/snapshot/restored-ids`).then((r) => r.data),
  deleteRestoredIds: (configId: number, sid: number, ids: number[]): Promise<{ deleted: number }> =>
    api.delete(`/servers/${configId}/virtual-servers/${sid}/snapshot/restored-ids`, { data: { ids } }).then((r) => r.data),
  getConnectionInfo: (configId: number, sid: number) =>
    api.get(`/servers/${configId}/virtual-servers/${sid}/connection-info`).then((r) => r.data),
  resetPermissions: (configId: number, sid: number) =>
    api.post(`/servers/${configId}/virtual-servers/${sid}/permission-reset`).then((r) => r.data),

  // Instance
  instanceInfo: (configId: number) =>
    api.get(`/servers/${configId}/instance`).then((r) => r.data),
  instanceEdit: (configId: number, data: any) =>
    api.put(`/servers/${configId}/instance`, data).then((r) => r.data),
  hostInfo: (configId: number) =>
    api.get(`/servers/${configId}/instance/host`).then((r) => r.data),
  version: (configId: number) =>
    api.get(`/servers/${configId}/instance/version`).then((r) => r.data),
  bindings: (configId: number) =>
    api.get(`/servers/${configId}/instance/bindings`).then((r) => r.data),
};
