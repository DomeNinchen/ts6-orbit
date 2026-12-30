import type { TFunction } from 'i18next';

export interface ExportedGroup {
  name: string;
  permissions?: { permsid: string; permvalue: number; permnegated: number; permskip: number }[] | null;
}

/** The groups of an export file. A file with anything wrong in it is refused as a whole: throws with the text for the user. */
export function readGroupExport(text: string, t: TFunction, type?: 'server' | 'channel'): ExportedGroup[] {
  const P = `pages.${type ?? 'server'}Groups`;
  let payload: any;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(t(`${P}.invalidJson`));
  }
  if (payload?.format !== 'ts6manager-group-export' || !Array.isArray(payload.groups)) throw new Error(t(`${P}.notValidGroupExport`));
  if (type === 'server' && payload.groupType !== 'server') throw new Error(t(payload.groupType === 'channel' ? `${P}.wrongExportTypeChannel` : `${P}.notValidServerExport`));
  if (type === 'channel' && payload.groupType !== 'channel') throw new Error(t(payload.groupType === 'server' ? `${P}.wrongExportTypeServer` : `${P}.notValidChannelExport`));
  if (payload.groups.length === 0) throw new Error(t(`${P}.emptyExportFile`));
  for (const [i, group] of payload.groups.entries()) {
    if (typeof group?.name !== 'string' || !group.name.trim()) throw new Error(t(`${P}.importGroupWithoutName`, { number: i + 1 }));
    if (group.permissions != null && !Array.isArray(group.permissions)) throw new Error(t(`${P}.importPermissionsNoList`, { name: group.name }));
  }
  return payload.groups;
}
