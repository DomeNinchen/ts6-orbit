// Packages (#714): a server template file kept in the library, put together from its entries. Everything here
// works on the file alone; the routes are in user-templates.routes.ts.
import { FLOW_TEMPLATE_OBJECT_TYPES, PACKAGE_COUNT_MAX, SERVER_TEMPLATE_FIRST_REF, SERVER_TEMPLATE_FORMAT, SERVER_TEMPLATE_FORMAT_VERSION } from '@ts6/common';
import type { FlowTemplateFile, MusicBotTemplate, PackageLayout, PackageSaveResult, ServerTemplateChannel, ServerTemplateFile, ServerTemplateGroup, ServerTemplatePerms } from '@ts6/common';
import { AppError } from '../middleware/error-handler.js';
import { withoutLocalNumbers } from './server-template.js';

/** TeamSpeak lists groups by this permission, then by id. */
const SORT = 'i_group_sort_id';
const GROUP_LISTS = { serverGroup: 'serverGroups', channelGroup: 'channelGroups' } as const;
/** The lists that an input of a flow can point to. */
const INPUT_LISTS: Partial<Record<string, 'serverGroups' | 'channelGroups' | 'channels'>> = { servergroup: 'serverGroups', channelgroup: 'channelGroups', channel: 'channels' };

type Entry = { id: number; kind: string; name: string; file: string };
type EntryKind = PackageSaveResult['entries'][number]['kind'];

export const emptyPackage = (name: string): ServerTemplateFile => ({
  format: SERVER_TEMPLATE_FORMAT, formatVersion: SERVER_TEMPLATE_FORMAT_VERSION, name, serverGroups: [], channelGroups: [], channels: [],
});

/** Next minor version (1.2.3 -> 1.3.0), so a deploy of the replaced entry shows as an update of earlier deploys. */
export const nextMinor = (v: string) => {
  const [major, minor] = v.split(/[.+-]/).map((n) => Number.parseInt(n) || 0);
  return `${major}.${minor + 1}.0`;
};

const refsIn = (flow: FlowTemplateFile) => flow.inputs.filter((i) => i.type in INPUT_LISTS && i.default).flatMap((i) => i.default!.split(',').map(Number));

/** A number no object has, and none had that a flow still points to. */
function refs(file: ServerTemplateFile): () => number {
  const used = [...file.serverGroups, ...file.channelGroups, ...file.channels].map((o) => o.ref).concat((file.flows ?? []).flatMap(refsIn));
  let last = used.reduce((max, ref) => Math.max(max, ref), SERVER_TEMPLATE_FIRST_REF - 1);
  return () => ++last;
}

const sortOf = (perms: ServerTemplatePerms) => { const v = perms[SORT] ?? 0; return typeof v === 'number' ? v : v.value; };
function withSort(g: ServerTemplateGroup, value: number): ServerTemplateGroup {
  if (sortOf(g.perms) === value) return g;
  const old = g.perms[SORT];
  return { ...g, perms: { ...g.perms, [SORT]: typeof old === 'object' ? { ...old, value } : value } };
}

/** The groups that stay, in the order asked for: their sort numbers change places, and no two are the same where the order was changed. */
function arrangeGroups(groups: ServerTemplateGroup[], wanted: number[] | undefined): ServerTemplateGroup[] {
  const picked = pick(groups, wanted, (g) => g.ref);
  const place = new Map(groups.map((g, i) => [g.ref, i]));
  if (picked.every((g, i) => i === 0 || place.get(picked[i - 1].ref)! < place.get(g.ref)!)) return picked;
  let last = -Infinity;
  const numbers = picked.map((g) => sortOf(g.perms)).sort((a, b) => a - b).map((n) => (last = Math.max(n, last + 1)));
  return picked.map((g, i) => withSort(g, numbers[i]));
}

function pick<T>(list: T[], wanted: number[] | undefined, keyOf: (item: T, i: number) => number): T[] {
  if (wanted === undefined) return list;
  const left = new Map(list.map((item, i) => [keyOf(item, i), item]));
  return wanted.map((key) => {
    const item = left.get(key);
    if (!item) throw new AppError(400, `The package has no object ${key}, or it is named twice`);
    left.delete(key);
    return item;
  });
}

/** Every channel below its parent, siblings in the order of the list. */
function arrangeChannels(channels: ServerTemplateChannel[], wanted: PackageLayout['channels']): ServerTemplateChannel[] {
  if (wanted === undefined) return channels;
  const picked = pick(channels, wanted.map((c) => c.ref), (c) => c.ref).map((c, i) => ({ ...c, parent: wanted[i].parent }));
  const below = new Map<number, ServerTemplateChannel[]>();
  for (const c of picked) below.set(c.parent, [...below.get(c.parent) ?? [], c]);
  const out: ServerTemplateChannel[] = [];
  const walk = (parent: number) => { for (const c of below.get(parent) ?? []) { out.push(c); walk(c.ref); } };
  walk(0);
  if (out.length !== picked.length) throw new AppError(400, 'Every channel must stand at the top level or below another channel of the package');
  return out;
}

type Changes = Record<number, { name?: string; count?: number }> | undefined;
/** The names of the instances of one object. */
function instances(changes: Changes, ref: number, name: string): string[] {
  const { name: other = name, count = 1 } = changes?.[ref] ?? {};
  if (typeof other !== 'string' || !Number.isInteger(count) || count < 1 || count > PACKAGE_COUNT_MAX) throw new AppError(400, `A name must be a text and the number of instances 1 to ${PACKAGE_COUNT_MAX}`);
  return Array.from({ length: count }, (_, i) => (i === 0 ? other.trim() : `${other.trim()} ${i + 1}`));
}

const multiplyGroups = (groups: ServerTemplateGroup[], changes: Changes, next: () => number) =>
  groups.flatMap((g) => instances(changes, g.ref, g.name).map((name, i) => ({ ...g, ref: i === 0 ? g.ref : next(), name })));

/** Each instance has everything below the channel, with instances of its own. */
function multiplyChannels(channels: ServerTemplateChannel[], changes: Changes, next: () => number): ServerTemplateChannel[] {
  const below = new Map<number, ServerTemplateChannel[]>();
  for (const c of channels) below.set(c.parent, [...below.get(c.parent) ?? [], c]);
  const out: ServerTemplateChannel[] = [];
  const add = (c: ServerTemplateChannel, parent: number, first: boolean) => instances(changes, c.ref, c.fields.channel_name).forEach((channel_name, i) => {
    const original = first && i === 0;
    const { default: isDefault, ...rest } = c;
    const ref = original ? c.ref : next();
    out.push({ ...rest, ref, parent, fields: { ...c.fields, channel_name }, ...(original && isDefault ? { default: true as const } : {}) });
    if (out.length > 5000) throw new AppError(400, 'These are more than 5000 channels', undefined, 'TOO_MANY_CHANNELS');
    for (const sub of below.get(c.ref) ?? []) add(sub, ref, original);
  });
  for (const c of below.get(0) ?? []) add(c, 0, true);
  return out;
}

export function arrangePackage(file: ServerTemplateFile, layout: PackageLayout): ServerTemplateFile {
  const next = refs(file);
  const { changes } = layout;
  const out: ServerTemplateFile = {
    ...file, serverGroups: multiplyGroups(arrangeGroups(file.serverGroups, layout.serverGroups), changes?.serverGroups, next),
    channelGroups: multiplyGroups(arrangeGroups(file.channelGroups, layout.channelGroups), changes?.channelGroups, next),
    channels: multiplyChannels(arrangeChannels(file.channels, layout.channels), changes?.channels, next),
  };
  if (file.flows) out.flows = pick(file.flows, layout.flows, (_f, i) => i);
  if (file.musicBots) out.musicBots = pick(file.musicBots, layout.musicBots, (_b, i) => i);
  if (layout.server === false) delete out.server;
  if (out.server) {
    const server = { ...out.server };
    const has = (list: ServerTemplateGroup[], ref?: number) => list.some((g) => g.ref === ref);
    if (!has(out.serverGroups, server.defaultServerGroup)) delete server.defaultServerGroup;
    for (const key of ['defaultChannelGroup', 'defaultChannelAdminGroup'] as const) if (!has(out.channelGroups, server[key])) delete server[key];
    out.server = server;
  }
  return out;
}

/** The tree of a library entry in place of the one of that name: what has the same path keeps its number, so flows still find it. */
function putChannels(file: ServerTemplateFile, tree: ServerTemplateChannel[], next: () => number): boolean {
  // A file from elsewhere may list them level by level; here a tree is one piece.
  file.channels = arrangeChannels(file.channels, file.channels.map(({ ref, parent }) => ({ ref, parent })));
  const at = file.channels.findIndex((c) => c.parent === 0 && c.fields.channel_name === tree[0].fields.channel_name);
  const old = new Map<string, ServerTemplateChannel>();
  const paths = new Map<number, string>();
  const pathOf = (c: ServerTemplateChannel) => { const path = `${paths.get(c.parent) ?? ''}/${JSON.stringify(c.fields.channel_name)}`; paths.set(c.ref, path); return path; };
  let end = at;
  if (at >= 0) {
    do { old.set(pathOf(file.channels[end]), file.channels[end]); end++; } while (end < file.channels.length && file.channels[end].parent !== 0);
    paths.clear();
  }
  const refOf = new Map<number, number>([[0, 0]]);
  const block = tree.map((c) => {
    const was = old.get(pathOf(c));
    refOf.set(c.ref, was?.ref ?? next());
    return { ...c, ref: refOf.get(c.ref)!, parent: refOf.get(c.parent)!, ...(was?.default ? { default: true as const } : {}) };
  });
  file.channels.splice(at < 0 ? file.channels.length : at, end - at, ...block);
  return at >= 0;
}

/** In place of the one of that name, else at the end. */
function put<T extends { name: string }>(list: T[], item: T): boolean {
  const at = list.findIndex((o) => o.name === item.name);
  if (at < 0) list.push(item); else list[at] = item;
  return at >= 0;
}

/** Puts a copy of library entries into the package (in place). */
export function addEntries(file: ServerTemplateFile, entries: Entry[]): PackageSaveResult['entries'] {
  const next = refs(file);
  const seen = new Set<string>();
  const results = entries.map((e): PackageSaveResult['entries'][number] => {
    const kind = e.kind as EntryKind;
    const data = JSON.parse(e.file);
    const result = { id: e.id, kind, name: e.name };
    if (seen.has(`${kind}:${e.name}`)) return { ...result, status: 'skipped' };
    seen.add(`${kind}:${e.name}`);
    let replaced: boolean;
    if (kind === 'channel') replaced = putChannels(file, (data as ServerTemplateFile).channels, next);
    else if (kind === 'flow') replaced = put(file.flows ??= [], fromLibrary(data as FlowTemplateFile));
    else if (kind === 'musicBot') replaced = put(file.musicBots ??= [], { name: e.name, ...(data as MusicBotTemplate) });
    else {
      const list = file[GROUP_LISTS[kind]];
      const [group] = (data as ServerTemplateFile)[GROUP_LISTS[kind]];
      replaced = put(list, { ...group, ref: list.find((g) => g.name === group.name)?.ref ?? next() });
    }
    return { ...result, status: replaced ? 'replaced' : 'added' };
  });
  // As TeamSpeak will show them.
  for (const key of ['serverGroups', 'channelGroups'] as const) file[key].sort((a, b) => sortOf(a.perms) - sortOf(b.perms));
  linkFlows(file);
  return results;
}

/** A saved flow names objects by their ids on the server it was saved from; only the names mean something here. */
function fromLibrary(flow: FlowTemplateFile): FlowTemplateFile {
  for (const input of flow.inputs) {
    if (!input.default || !FLOW_TEMPLATE_OBJECT_TYPES.includes(input.type)) continue;
    delete input.default;
    // Nobody knows what it was: with a name that no object can have, the setting is listed as still to fill in.
    if (!input.names?.length) input.names = [''];
  }
  withoutLocalNumbers(flow);
  return flow;
}

/** Points flows to the objects of the package that have the names they know, so that a later rename does not lose them. */
export function linkFlows(file: ServerTemplateFile): void {
  for (const flow of file.flows ?? []) {
    for (const input of flow.inputs) {
      const list = INPUT_LISTS[input.type];
      if (!list || !input.names?.length) continue;
      const objects: Array<ServerTemplateGroup | ServerTemplateChannel> = file[list];
      if (input.default && !input.default.split(',').every((ref) => objects.some((o) => o.ref === Number(ref)))) delete input.default;
      if (input.default) continue;
      const found = input.names.map((name) => objects.filter((o) => ('fields' in o ? o.fields.channel_name : o.name) === name));
      if (found.every((f) => f.length === 1)) input.default = found.map(([o]) => o.ref).join(',');
    }
  }
}
