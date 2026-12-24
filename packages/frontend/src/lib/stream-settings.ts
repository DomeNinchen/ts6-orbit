import type { StreamDefaults } from '../api/settings.api';

export const STREAM_FIELDS = [
  'preset', 'framerate', 'bitrate', 'volume', 'idleStopMinutes', 'maxVideoMinutes', 'liveAudioEnabled', 'liveVideoEnabled', 'liveMaxMinutes', 'maxStreams',
] as const satisfies readonly (keyof StreamDefaults)[];

/** What is typed in the form: only the touched fields, '' for one that was emptied. */
export type StreamDraft = { [K in keyof StreamDefaults]?: StreamDefaults[K] | '' };

/** The values all these connections have in common; a field they differ in is missing. */
export function commonValues(all: StreamDefaults[]): Partial<StreamDefaults> {
  return Object.fromEntries(STREAM_FIELDS.filter((f) => all.every((s) => s[f] === all[0]?.[f])).map((f) => [f, all[0]?.[f]]));
}

/** What saving has to send: a field that is emptied, or back at the value every connection has, stays as it is. */
export function changedValues(draft: StreamDraft, common: Partial<StreamDefaults>): Partial<StreamDefaults> {
  return Object.fromEntries(STREAM_FIELDS.filter((f) => draft[f] !== undefined && draft[f] !== '' && draft[f] !== common[f]).map((f) => [f, draft[f]]));
}
