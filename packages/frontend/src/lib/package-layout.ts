import type { PackageLayout, ServerTemplateFile } from '@ts6/common';

/** What is in a package and in which order, with every list there. */
export type FullLayout = Required<PackageLayout>;
export type LayoutChange = 'up' | 'down' | 'in' | 'out' | 'remove';
type Place = FullLayout['channels'][number];

export const layoutOf = (file: ServerTemplateFile): FullLayout => ({
  serverGroups: file.serverGroups.map((g) => g.ref),
  channelGroups: file.channelGroups.map((g) => g.ref),
  channels: file.channels.map(({ ref, parent }) => ({ ref, parent })),
  flows: (file.flows ?? []).map((_f, i) => i),
  musicBots: (file.musicBots ?? []).map((_b, i) => i),
  server: file.server !== undefined,
});

function swap<T>(list: T[], a: number, b: number): T[] {
  const out = [...list];
  [out[a], out[b]] = [out[b], out[a]];
  return out;
}

/** Groups, flows and music bots: a list without levels. */
export function changeList(list: number[], item: number, change: LayoutChange): number[] {
  if (change === 'remove') return list.filter((i) => i !== item);
  const at = list.indexOf(item);
  const to = at + (change === 'up' ? -1 : 1);
  return at < 0 || to < 0 || to >= list.length ? list : swap(list, at, to);
}

/** A channel with its level and the refs of its neighbours of the same level. */
export interface ChannelRow extends Place { depth: number; above?: number; below?: number }

/** Every channel below its parent, siblings in the order of the list. */
export function channelRows(channels: Place[]): ChannelRow[] {
  const children = new Map<number, Place[]>();
  for (const c of channels) {
    const list = children.get(c.parent);
    if (list) list.push(c); else children.set(c.parent, [c]);
  }
  const rows: ChannelRow[] = [];
  const walk = (parent: number, depth: number) => children.get(parent)?.forEach(({ ref }, i, all) => {
    rows.push({ ref, parent, depth, above: all[i - 1]?.ref, below: all[i + 1]?.ref });
    walk(ref, depth + 1);
  });
  walk(0, 0);
  return rows;
}

/** The channels that stand beside another one of the same name, which TeamSpeak does not allow. */
export function sameNames(channels: Place[], nameOf: (ref: number) => string): Set<number> {
  const first = new Map<string, number>();
  const out = new Set<number>();
  for (const { ref, parent } of channels) {
    const key = `${parent}/${nameOf(ref)}`;
    const other = first.get(key);
    if (other === undefined) first.set(key, ref); else out.add(other).add(ref);
  }
  return out;
}

const places = (rows: ChannelRow[]): Place[] => rows.map(({ ref, parent }) => ({ ref, parent }));

/** Moves or removes a channel with everything below it. `in`: last child of the one above it, `out`: right after its parent. */
export function changeChannel(channels: Place[], ref: number, change: LayoutChange): Place[] {
  const rows = channelRows(channels);
  const list = places(rows);
  const at = rows.findIndex((r) => r.ref === ref);
  if (at < 0) return channels;
  const { parent, depth, above, below } = rows[at];
  const indexOf = (other: number) => list.findIndex((c) => c.ref === other);
  if (change === 'remove') {
    let end = at + 1;
    while (end < rows.length && rows[end].depth > depth) end++;
    list.splice(at, end - at);
    return list;
  }
  if (change === 'in') return above === undefined ? channels : places(channelRows([...list.filter((c) => c.ref !== ref), { ref, parent: above }]));
  if (change === 'out') {
    if (parent === 0) return channels;
    list.splice(at, 1);
    const over = indexOf(parent);
    list.splice(over + 1, 0, { ref, parent: list[over].parent });
    return places(channelRows(list));
  }
  const other = change === 'up' ? above : below;
  return other === undefined ? channels : places(channelRows(swap(list, at, indexOf(other))));
}
