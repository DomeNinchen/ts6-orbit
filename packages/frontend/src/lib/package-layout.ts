import { CHANNEL_NAME_MAX, GROUP_NAME_MAX } from '@ts6/common';
import type { PackageLayout, ServerTemplateFile } from '@ts6/common';

/** What is in a package and in which order, with every list there. */
export type FullLayout = Required<PackageLayout>;
export type LayoutChange = 'up' | 'down' | 'in' | 'out' | 'remove';
type Place = FullLayout['channels'][number];
/** What can be renamed and multiplied. */
export type NamedList = keyof FullLayout['changes'];
export type NameChange = { name?: string; count?: number };

export const layoutOf = (file: ServerTemplateFile): FullLayout => ({
  serverGroups: file.serverGroups.map((g) => g.ref),
  channelGroups: file.channelGroups.map((g) => g.ref),
  channels: file.channels.map(({ ref, parent }) => ({ ref, parent })),
  flows: (file.flows ?? []).map((_f, i) => i),
  musicBots: (file.musicBots ?? []).map((_b, i) => i),
  server: file.server !== undefined,
  changes: {},
});

export const isEmptyLayout = (l: FullLayout) => !l.server && [l.serverGroups, l.channelGroups, l.channels, l.musicBots, l.flows].every((list) => list.length === 0);

/** Another name or number of instances for one object; what is not in `change` stays. */
export const withChange = (layout: FullLayout, list: NamedList, ref: number, change: NameChange): FullLayout => (
  { ...layout, changes: { ...layout.changes, [list]: { ...layout.changes[list], [ref]: { ...layout.changes[list]?.[ref], ...change } } } });

/** What the instances of an object are called, as the backend names them: "Name", "Name 2", "Name 3". */
export const instanceNames = (name: string, { name: other = name, count = 1 }: NameChange = {}): string[] =>
  Array.from({ length: count }, (_, i) => (i === 0 ? other.trim() : `${other.trim()} ${i + 1}`));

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

/** What stands beside another one of the same name, instances included, by ref with that name. */
export function sameNames(places: Place[], namesOf: (ref: number) => string[]): Map<number, string> {
  const first = new Map<string, number>();
  const out = new Map<number, string>();
  for (const { ref, parent } of places) {
    for (const name of namesOf(ref)) {
      const key = `${parent}/${name}`;
      const other = first.get(key);
      if (other === undefined) first.set(key, ref); else out.set(other, name).set(ref, name);
    }
  }
  return out;
}

export interface NameProblem { kind: 'noName' | 'longName' | 'sameName'; name: string; max: number }

/** The names that cannot be used like this, by list and ref: the backend would refuse them. */
export function nameProblems(file: ServerTemplateFile, layout: FullLayout): Record<NamedList, Map<number, NameProblem>> {
  const check = (list: NamedList, objects: Array<{ ref: number; name: string }>, places: Place[], max: number) => {
    const known = new Map(objects.map((o) => [o.ref, o.name]));
    const names = new Map(places.map(({ ref }) => [ref, instanceNames(known.get(ref)!, layout.changes[list]?.[ref])]));
    const out = new Map<number, NameProblem>();
    for (const [ref, name] of sameNames(places, (r) => names.get(r)!)) out.set(ref, { kind: 'sameName', name, max });
    for (const [ref, all] of names) {
      const longest = all[all.length - 1];
      if (all[0] === '') out.set(ref, { kind: 'noName', name: '', max });
      else if ([...longest].length > max) out.set(ref, { kind: 'longName', name: longest, max });
    }
    return out;
  };
  const top = (refs: number[]) => refs.map((ref) => ({ ref, parent: 0 }));
  return {
    serverGroups: check('serverGroups', file.serverGroups, top(layout.serverGroups), GROUP_NAME_MAX),
    channelGroups: check('channelGroups', file.channelGroups, top(layout.channelGroups), GROUP_NAME_MAX),
    channels: check('channels', file.channels.map((c) => ({ ref: c.ref, name: c.fields.channel_name })), layout.channels, CHANNEL_NAME_MAX),
  };
}

export const hasNameProblem = (file: ServerTemplateFile, layout: FullLayout) => Object.values(nameProblems(file, layout)).some((list) => list.size > 0);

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
