import type { CustomRoleKey, FlowApprovalItem, FlowMetrics, FlowVersionSummary, FlowTemplateFile, FlowTemplateTarget, FlowTemplateUpdate, FlowTemplateWarning, FlowTestReport, UserAvatarRef, UserPermission, UserRole } from '@ts6/common';
import api from './client';

/** An entry of the template library (#556). */
export interface LibraryTemplate { id: number; name: string; description: string | null; version: string; createdById: number | null; createdByName: string | null; userAvatar?: UserAvatarRef; createdAt: string; updatedAt: string }

/** The template library (#556): flows saved for the whole instance. Deploying is botsApi.importTemplate with the stored file. */
export const flowLibraryApi = {
  list: (): Promise<LibraryTemplate[]> => api.get('/user-templates/flows').then((r) => r.data),
  get: (id: number): Promise<LibraryTemplate & { file: string }> => api.get(`/user-templates/flows/${id}`).then((r) => r.data),
  /** Saves a flow (built on the server from the flow); replaceId: in place of an entry of one's own. */
  save: (data: { botId: number; name: string; description?: string; author?: string; names?: Record<string, string[]>; replaceId?: number }): Promise<LibraryTemplate> =>
    api.post('/user-templates/flows', data).then((r) => r.data),
  /** Admin: a template file into the library. */
  saveFile: (file: string): Promise<LibraryTemplate> => api.post('/user-templates/flows/file', { file }).then((r) => r.data),
  delete: (id: number) => api.delete(`/user-templates/flows/${id}`),
};

export const botsApi = {
  list: () => api.get('/bots').then((r) => r.data),
  /** Approvals flows ask for (#49): every pending one, whatever the server, plus the newest decided ones (of `on` when given). */
  approvals: (on?: { configId: number; sid?: number }): Promise<{ pending: FlowApprovalItem[]; recent: FlowApprovalItem[] }> =>
    api.get('/bots/approvals', { params: on }).then((r) => r.data),
  decideApproval: (id: number, decision: 'approve' | 'reject') => api.post(`/bots/approvals/${id}/decide`, { decision }).then((r) => r.data),
  get: (id: number) => api.get(`/bots/${id}`).then((r) => r.data),
  create: (data: any) => api.post('/bots', data).then((r) => r.data),
  update: (id: number, data: any) => api.put(`/bots/${id}`, data).then((r) => r.data),
  delete: (id: number) => api.delete(`/bots/${id}`),
  /** confirmDeletes: the admin confirmed a flow that really deletes (409 CONFIRM_DELETES otherwise). */
  enable: (id: number, confirmDeletes?: boolean) => api.post(`/bots/${id}/enable`, confirmDeletes ? { confirmDeletes } : {}).then((r) => r.data),
  disable: (id: number) => api.post(`/bots/${id}/disable`).then((r) => r.data),
  /** Admin: approves an imported subflow (a flow is approved by switching it on). */
  approve: (id: number) => api.post(`/bots/${id}/approve`).then((r) => r.data),
  exportTemplate: (id: number): Promise<{ template: FlowTemplateFile; warnings: FlowTemplateWarning[] }> => api.get(`/bots/${id}/export`).then((r) => r.data),
  previewImport: (data: { file: string; serverConfigId: number; virtualServerId: number }): Promise<{ updates: FlowTemplateUpdate[] }> =>
    api.post('/bots/import/preview', data).then((r) => r.data),
  importTemplate: (data: { file: string; serverConfigId: number; virtualServerId: number; values?: Record<string, string>; secretMap?: Record<string, string>; name?: string }): Promise<{ id: number; name: string; subflows: { id: number; name: string }[]; secrets: FlowTemplateTarget[]; missingSecrets: string[]; warnings: FlowTemplateWarning[] }> =>
    api.post('/bots/import', data).then((r) => r.data),
  duplicate: (id: number, data: { name: string; serverConfigId: number; virtualServerId: number; values: Record<string, string>; secretMap: Record<string, string> }): Promise<{ id: number; name: string; subflows: { id: number; name: string }[]; secrets: FlowTemplateTarget[]; missingSecrets: string[]; missingGlobals: string[]; warnings: FlowTemplateWarning[] }> =>
    api.post(`/bots/${id}/duplicate`, data).then((r) => r.data),
  executions: (id: number) => api.get(`/bots/${id}/executions`).then((r) => r.data),
  metrics: (id: number): Promise<FlowMetrics> => api.get(`/bots/${id}/metrics`).then((r) => r.data),
  executionLogs: (botId: number, execId: number) =>
    api.get(`/bots/${botId}/executions/${execId}/logs`).then((r) => r.data),
  cancelExecution: (botId: number, execId: number) => api.post(`/bots/${botId}/executions/${execId}/cancel`),
  /** Starts the flow from the beginning with this execution's trigger data (#701). */
  rerunExecution: (botId: number, execId: number) => api.post(`/bots/${botId}/executions/${execId}/rerun`),
  /** Saved versions of the flow, newest first (#48). */
  versions: (id: number): Promise<FlowVersionSummary[]> => api.get(`/bots/${id}/versions`).then((r) => r.data),
  version: (id: number, versionId: number): Promise<FlowVersionSummary & { flowData: unknown }> => api.get(`/bots/${id}/versions/${versionId}`).then((r) => r.data),
  setVersionNote: (id: number, versionId: number, note: string): Promise<FlowVersionSummary> => api.patch(`/bots/${id}/versions/${versionId}`, { note }).then((r) => r.data),
  /** Puts an older version back as the newest one (409 CONFIRM_DELETES like a save). */
  restoreVersion: (id: number, versionId: number, confirmDeletes?: boolean) =>
    api.post(`/bots/${id}/versions/${versionId}/restore`, confirmDeletes ? { confirmDeletes } : {}).then((r) => r.data),
  /** A test run of the flow (stored, or the editor's unsaved graph as flowData); changes nothing. */
  test: (id: number, body: { flowData?: unknown; triggerNodeId?: string; event?: Record<string, string>; forceBranches?: Record<string, boolean | string>; strictVariables?: boolean }): Promise<FlowTestReport> =>
    api.post(`/bots/${id}/test`, body).then((r) => r.data),
};

export interface UserSession {
  id: number;
  createdAt: string;
  expiresAt: string;
}

export interface FixedRoleSetup { role: UserRole; permissions: UserPermission[]; defaults: UserPermission[]; changed: boolean; users: string[] }
export interface CustomRoleSetup { id: number; role: CustomRoleKey; name: string; permissions: UserPermission[]; users: string[] }

/** The roles as the admin set them up (admin only). */
export const rolesApi = {
  list: (): Promise<{ fixed: FixedRoleSetup[]; custom: CustomRoleSetup[] }> => api.get('/roles').then((r) => r.data),
  setFixed: (role: UserRole, permissions: UserPermission[]) => api.put(`/roles/fixed/${role}`, { permissions }),
  resetFixed: (role: UserRole) => api.delete(`/roles/fixed/${role}`),
  createCustom: (name: string, permissions: UserPermission[]): Promise<{ id: number; role: CustomRoleKey }> =>
    api.post('/roles/custom', { name, permissions }).then((r) => r.data),
  updateCustom: (id: number, name: string, permissions: UserPermission[]) => api.put(`/roles/custom/${id}`, { name, permissions }),
  deleteCustom: (id: number) => api.delete(`/roles/custom/${id}`),
};

export const usersApi = {
  list: () => api.get('/users').then((r) => r.data),
  create: (data: any) => api.post('/users', data).then((r) => r.data),
  update: (id: number, data: any) => api.put(`/users/${id}`, data),
  delete: (id: number) => api.delete(`/users/${id}`),
  getServerAccess: (id: number): Promise<{ serverConfigIds: number[]; grants: { serverConfigId: number; allVirtualServers: boolean; sids: number[] }[] }> =>
    api.get(`/users/${id}/server-access`).then((r) => r.data),
  /** Per connection the virtual servers the account may use (ignored for a connection without WebQuery, which is granted whole). */
  setServerAccess: (id: number, grants: { serverConfigId: number; sids: number[] }[]) => api.put(`/users/${id}/server-access`, { grants }),
  /** Per server connection, how many server groups are marked protected (any virtual server). */
  protectedGroups: (): Promise<{ serverConfigId: number; count: number }[]> => api.get('/users/protected-groups').then((r) => r.data),
  getSessions: (id: number): Promise<UserSession[]> => api.get(`/users/${id}/sessions`).then((r) => r.data),
  revokeSession: (id: number, sessionId: number) => api.delete(`/users/${id}/sessions/${sessionId}`),
  revokeAllSessions: (id: number): Promise<{ revoked: number }> => api.delete(`/users/${id}/sessions`).then((r) => r.data),
};
