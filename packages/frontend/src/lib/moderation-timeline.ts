import type { ModerationActionEntry, ModerationCaseSummary, ModerationFile, ModerationWarningEntry, TemporaryGroupEntry } from '@ts6/common';

export type TimelineEntry = { key: string; at: string } & (
  | { type: 'action'; action: ModerationActionEntry }
  | { type: 'warning'; warning: ModerationWarningEntry }
  | { type: 'group'; group: TemporaryGroupEntry }
  | { type: 'case'; entry: ModerationCaseSummary }
);

/** The one history of a client's file: kicks, bans, moves, warnings, temporary groups and cases, the newest first. */
export function timelineOf(file: Pick<ModerationFile, 'actions' | 'warnings' | 'temporaryGroups' | 'cases'>, withMoves: boolean): TimelineEntry[] {
  return [
    ...file.actions.filter((a) => withMoves || a.kind !== 'move').map((action) => ({ type: 'action' as const, key: `a${action.id}`, at: action.createdAt, action })),
    ...file.warnings.map((warning) => ({ type: 'warning' as const, key: `w${warning.id}`, at: warning.createdAt, warning })),
    ...file.temporaryGroups.map((group) => ({ type: 'group' as const, key: `g${group.id}`, at: group.grantedAt, group })),
    ...file.cases.map((entry) => ({ type: 'case' as const, key: `c${entry.id}`, at: entry.createdAt, entry })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
