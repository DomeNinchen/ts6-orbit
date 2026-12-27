// Which new id a group or channel got when it was brought back (#702). TeamSpeak never gives an id out
// twice, not even after a snapshot deploy (measured on 6.0.0-beta15), so an entry holds as long as its
// new id is on the server; no expiry (his decision). Entries name the server they are for by its unique
// id, so they say nothing about another TeamSpeak server that the connection is pointed at later.
import type { SnapshotObjectKind, SnapshotSwitchOutcome, SnapshotSwitchRequest } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { goneReference, loadReferences, readLiveServer, referencesTo, switchReferences, type QueryClient, type SwitchItem, type SwitchServices } from './id-references.js';

type Row = { sourceUid: string; kind: string; oldId: number; newId: number };
/** undefined: it was not brought back, or that one is gone too. ambiguous: brought back more than once. */
export type CurrentId = number | 'ambiguous' | undefined;

export class RestoredIds {
  private constructor(
    private readonly prisma: PrismaClient,
    private readonly target: { serverConfigId: number; sid: number; serverUid: string },
    private readonly rows: Row[],
  ) {}

  static async load(prisma: PrismaClient, serverConfigId: number, sid: number, serverUid: string): Promise<RestoredIds> {
    const target = { serverConfigId, sid, serverUid };
    return new RestoredIds(prisma, target, await prisma.restoredId.findMany({ where: target, select: { sourceUid: true, kind: true, oldId: true, newId: true } }));
  }

  /** The object on the server now for one from `sourceUid`, also when a restored one was itself deleted and restored again. */
  current(sourceUid: string, kind: SnapshotObjectKind, oldId: number, live: (id: number) => boolean): CurrentId {
    const found = new Set<number>();
    const seen = new Set<string>();
    const walk = (uid: string, id: number) => {
      if (seen.has(`${uid}:${id}`)) return;
      seen.add(`${uid}:${id}`);
      for (const r of this.rows) {
        if (r.sourceUid !== uid || r.kind !== kind || r.oldId !== id) continue;
        if (live(r.newId)) found.add(r.newId);
        else walk(this.target.serverUid, r.newId);
      }
    };
    walk(sourceUid, oldId);
    return found.size > 1 ? 'ambiguous' : [...found][0];
  }

  /**
   * The ids under which this server's settings may still name an object of its own: the one in the snapshot,
   * and any it got from an earlier restore that is gone again (places may have been switched to that one).
   */
  former(kind: SnapshotObjectKind, oldId: number, live: (id: number) => boolean): number[] {
    const out = new Set([oldId]);
    for (const id of out) {
      for (const r of this.rows) if (r.sourceUid === this.target.serverUid && r.kind === kind && r.oldId === id && !live(r.newId)) out.add(r.newId);
    }
    return [...out];
  }

  /** Written right after the object was created. A failure costs the entry, not the restore. */
  async add(sourceUid: string, kind: SnapshotObjectKind, oldId: number, newId: number, name: string, createdBy: string): Promise<void> {
    this.rows.push({ sourceUid, kind, oldId, newId });
    try {
      await this.prisma.restoredId.create({ data: { ...this.target, sourceUid, kind, oldId, newId, name, createdBy } });
    } catch (err) {
      console.error(`[SnapshotRestore] Could not store that ${kind} ${oldId} is now ${newId}: ${(err as Error).message}`);
    }
  }
}

const LIVE = {
  serverGroup: { command: 'servergrouplist', id: 'sgid' },
  channelGroup: { command: 'channelgrouplist', id: 'cgid' },
  channel: { command: 'channellist', id: 'cid' },
} as const;

/** Switches the ticked places from the old id of each object to the one it has now. */
export async function switchRestoredIds(
  client: QueryClient, prisma: PrismaClient, configId: number, sid: number, items: SnapshotSwitchRequest['items'], services: SwitchServices,
): Promise<SnapshotSwitchOutcome[]> {
  const server = await readLiveServer(client, sid);
  const live = new Map<SnapshotObjectKind, Set<number>>();
  for (const kind of new Set(items.map((i) => i.kind))) {
    const rows: Array<Record<string, string>> = await client.execute(sid, LIVE[kind].command);
    // Only regular groups (type 1) are restored; templates and query groups have ids of their own.
    live.set(kind, new Set(rows.filter((r) => kind === 'channel' || String(r.type) === '1').map((r) => Number(r[LIVE[kind].id]))));
  }
  const ids = await RestoredIds.load(prisma, configId, sid, server.uid);
  const refs = await loadReferences(prisma, configId, sid, server);

  const out: SnapshotSwitchOutcome[] = [];
  const ready: SwitchItem[] = [];
  for (const { kind, oldId, places } of items) {
    const isLive = (id: number) => live.get(kind)!.has(id);
    const newId = ids.current(server.uid, kind, oldId, isLive);
    const reason = isLive(oldId) ? 'still-exists' as const : newId === undefined ? 'no-new-id' as const : newId === 'ambiguous' ? newId : null;
    const ownIds = ids.former(kind, oldId, isLive);
    if (reason === null) { ready.push({ kind, oldId, newId: newId as number, places, ids: ownIds }); continue; }
    const known = new Map(referencesTo(refs, kind, ownIds).map((r) => [r.key, r]));
    out.push(...[...new Set(places)].map((key): SnapshotSwitchOutcome => ({ ...(known.get(key) ?? goneReference(key)), kind, oldId, status: 'skipped', reason })));
  }
  const done = await switchReferences(refs, ready, services);
  return [...out, ...done.map(({ item, place, ...result }): SnapshotSwitchOutcome => ({ ...place, kind: item.kind, oldId: item.oldId, newId: item.newId, ...result }))];
}
