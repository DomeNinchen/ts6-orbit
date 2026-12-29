import type { SnapshotRestoreOutcome } from '@ts6/common';

export const keyOf = (o: SnapshotRestoreOutcome) => `${o.kind}:${o.oldId}`;

/** "Lobby / Team": where a channel sits in the source; a group's name as it is. */
export function pathOf(all: SnapshotRestoreOutcome[], o: SnapshotRestoreOutcome, name = o.createdAs ?? o.name): string {
  const parent = o.kind === 'channel' && o.parentOldId ? all.find((p) => p.kind === 'channel' && p.oldId === o.parentOldId) : undefined;
  return parent ? `${pathOf(all, parent)} / ${name}` : name;
}
