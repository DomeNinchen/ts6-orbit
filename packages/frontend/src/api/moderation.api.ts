import type {
  ModerationAssignee, ModerationCaseDetail, ModerationCaseList, ModerationCaseStatus, ModerationFile, ModerationKnownClient,
  ModerationNoteEntry, ModerationNoticeLanguage, ModerationNoticeSettings, ModerationPunishmentGroup, ModerationSettings, ModerationSettingsView, ModerationWarningEntry, TemporaryGroupEntry,
} from '@ts6/common';
import api from './client';

const base = (configId: number, sid: number) => `/servers/${configId}/vs/${sid}/moderation`;

export interface CaseQuery { status?: ModerationCaseStatus; assignee?: 'me' | 'none'; q?: string }

export const moderationApi = {
  cases: (c: number, s: number, params: CaseQuery) => api.get(`${base(c, s)}/cases`, { params }).then((r) => r.data as ModerationCaseList),
  case: (c: number, s: number, id: number) => api.get(`${base(c, s)}/cases/${id}`).then((r) => r.data as ModerationCaseDetail),
  createCase: (c: number, s: number, body: { uid: string; title: string; note?: string; assigneeUserId: number | null }) =>
    api.post(`${base(c, s)}/cases`, body).then((r) => r.data as ModerationCaseDetail),
  updateCase: (c: number, s: number, id: number, body: { title?: string; assigneeUserId?: number | null }) =>
    api.put(`${base(c, s)}/cases/${id}`, body).then((r) => r.data as ModerationCaseDetail),
  closeCase: (c: number, s: number, id: number, closingNote: string) =>
    api.post(`${base(c, s)}/cases/${id}/close`, { closingNote }).then((r) => r.data as ModerationCaseDetail),
  reopenCase: (c: number, s: number, id: number) => api.post(`${base(c, s)}/cases/${id}/reopen`).then((r) => r.data as ModerationCaseDetail),
  deleteCase: (c: number, s: number, id: number) => api.delete(`${base(c, s)}/cases/${id}`),

  /** Into the case, or without one onto the client's file. */
  addNote: (c: number, s: number, to: { caseId: number } | { uid: string }, text: string) =>
    ('caseId' in to ? api.post(`${base(c, s)}/cases/${to.caseId}/notes`, { text }) : api.post(`${base(c, s)}/notes`, { uid: to.uid, text }))
      .then((r) => r.data as ModerationNoteEntry),
  deleteNote: (c: number, s: number, id: number) => api.delete(`${base(c, s)}/notes/${id}`),

  /** durationMs null: does not expire. language: of the default text, when the client is told. */
  warn: (c: number, s: number, body: { uid: string; caseId?: number; reason: string; durationMs: number | null; notify: boolean; language: ModerationNoticeLanguage }) =>
    api.post(`${base(c, s)}/warnings`, body).then((r) => r.data as ModerationWarningEntry),
  liftWarning: (c: number, s: number, id: number, reason: string) =>
    api.post(`${base(c, s)}/warnings/${id}/lift`, { reason }).then((r) => r.data as ModerationWarningEntry),
  deleteWarning: (c: number, s: number, id: number) => api.delete(`${base(c, s)}/warnings/${id}`),

  /** What a warned client gets to read. */
  notice: (c: number, s: number) => api.get(`${base(c, s)}/notice`).then((r) => r.data as ModerationNoticeSettings),

  applySuggestion: (c: number, s: number, body: { uid: string; key: string; reason: string }) => api.post(`${base(c, s)}/suggestion/apply`, body),
  dismissSuggestion: (c: number, s: number, body: { uid: string; key: string; reason: string }) => api.post(`${base(c, s)}/suggestion/dismiss`, body),

  punish: (c: number, s: number, caseId: number, body: { sgid: number; durationMs: number }) =>
    api.post(`${base(c, s)}/cases/${caseId}/punishments`, body).then((r) => r.data as TemporaryGroupEntry),
  revokePunishment: (c: number, s: number, caseId: number, id: number) =>
    api.post(`${base(c, s)}/cases/${caseId}/punishments/${id}/revoke`).then((r) => r.data as TemporaryGroupEntry),

  file: (c: number, s: number, uid: string) => api.get(`${base(c, s)}/file`, { params: { uid } }).then((r) => r.data as ModerationFile),
  /** Everything stored about the client on this virtual server (admin). */
  deleteFile: (c: number, s: number, uid: string) => api.delete(`${base(c, s)}/file`, { data: { uid } }),
  knownClients: (c: number, s: number, q: string) => api.get(`${base(c, s)}/clients`, { params: { q } }).then((r) => r.data as ModerationKnownClient[]),

  assignees: (c: number, s: number) => api.get(`${base(c, s)}/assignees`).then((r) => r.data as ModerationAssignee[]),
  punishmentGroups: (c: number, s: number) => api.get(`${base(c, s)}/punishment-groups`).then((r) => r.data as ModerationPunishmentGroup[]),
  settings: (c: number, s: number) => api.get(`${base(c, s)}/settings`).then((r) => r.data as ModerationSettingsView),
  saveSettings: (c: number, s: number, settings: Partial<ModerationSettings>) => api.put(`${base(c, s)}/settings`, settings).then((r) => r.data as { settings: ModerationSettings }),
};
