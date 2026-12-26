// Version history of bot flows (#48): bounds shared by backend and frontend, and a list entry.

import type { UserAvatarRef } from './auth.js';

/** Versions kept per flow (setting on the bot-log card). */
export const FLOW_VERSIONS_KEPT_DEFAULT = 50;
export const FLOW_VERSIONS_KEPT_MIN = 5;
export const FLOW_VERSIONS_KEPT_MAX = 500;
export const FLOW_VERSION_NOTE_MAX = 200;

export type FlowVersionSource = 'initial' | 'create' | 'import' | 'duplicate' | 'save' | 'restore';

/** One entry of a flow's version list (without its flowData). */
export interface FlowVersionSummary {
  id: number;
  createdAt: string;
  createdBy: string | null;
  userAvatar?: UserAvatarRef;
  source: FlowVersionSource;
  restoredFrom: number | null;
  note: string | null;
}
