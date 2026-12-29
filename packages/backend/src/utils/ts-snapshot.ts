// Reading a TeamSpeak 6 server snapshot ({version, data}) and comparing two of them.
// data = base64 of a zstd frame holding ServerQuery text: records split by '|', fields by ' ',
// `key=value` in query escaping, sections marked by bare begin_/end_ tokens (measured on
// 6.0.0-beta13.1 and beta15, format version 3; TeamSpeak does not document it). Read are the server's
// settings, groups, channels, memberships, permissions, and of a client its nickname and UID. API key
// and channel password hashes are never picked up; of the server's own keys and password hash only a
// digest is kept, enough to say that they changed.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { tsUnescape } from '@ts6/common';
import type {
  SnapshotClientRef,
  SnapshotCompareCounts,
  SnapshotCompareKind,
  SnapshotCompareResult,
  SnapshotFieldChange,
  SnapshotMemberChange,
  SnapshotObjectDiff,
  SnapshotPermChange,
  SnapshotPermValue,
} from '@ts6/common';
import { AppError } from '../middleware/error-handler.js';

export const SUPPORTED_SNAPSHOT_VERSIONS = ['3'];
/** A snapshot of a large server is a few MB of text; anything far beyond is not one. */
const MAX_TEXT_BYTES = 64 * 1024 * 1024;
const REQUIRED_MARKERS = ['end_virtualserver', 'begin_channels', 'end_channels', 'begin_permissions', 'server_groups', 'channel_groups', 'end_permissions'];

/**
 * The channel fields compared, by allowlist: a field a later beta adds (possibly a secret, like
 * channel_password and channel_security_salt today) stays out until it is named here.
 */
const CHANNEL_FIELDS = [
  'channel_name', 'channel_topic', 'channel_description', 'channel_name_phonetic',
  'channel_flag_permanent', 'channel_flag_semi_permanent', 'channel_flag_default', 'channel_flag_password',
  'channel_codec', 'channel_codec_quality', 'channel_codec_latency_factor', 'channel_codec_is_unencrypted',
  'channel_maxclients', 'channel_maxfamilyclients', 'channel_flag_maxclients_unlimited',
  'channel_flag_maxfamilyclients_unlimited', 'channel_flag_maxfamilyclients_inherited',
  'channel_banner_gfx_url', 'channel_banner_mode', 'channel_storage_quota',
] as const;

/**
 * The server settings shown with their value. Every other virtualserver_ field - keys, the password
 * hash, tokens, and whatever a later beta adds - is only reported as changed.
 */
export const SERVER_FIELDS = [
  'name', 'name_phonetic', 'nickname', 'welcomemessage', 'maxclients', 'reserved_slots', 'flag_password',
  'hostmessage', 'hostmessage_mode', 'hostbanner_url', 'hostbanner_gfx_url', 'hostbanner_gfx_interval', 'hostbanner_mode',
  'hostbutton_tooltip', 'hostbutton_url', 'hostbutton_gfx_url', 'icon_id',
  'default_server_group', 'default_channel_group', 'default_channel_admin_group',
  'needed_identity_security_level', 'mytsid_connect_only', 'min_client_version', 'min_android_version', 'min_ios_version',
  'codec_encryption_mode', 'weblist_enabled', 'channel_temp_delete_delay_default',
  'min_clients_in_channel_before_forced_silence', 'priority_speaker_dimm_modificator',
  'complain_autoban_count', 'complain_autoban_time', 'complain_remove_time',
  'antiflood_points_tick_reduce', 'antiflood_points_needed_command_block', 'antiflood_points_needed_ip_block', 'antiflood_points_needed_plugin_block',
  'log_client', 'log_query', 'log_channel', 'log_permissions', 'log_server', 'log_filetransfer',
  'max_download_total_bandwidth', 'max_upload_total_bandwidth', 'download_quota', 'upload_quota', 'storage_quota',
  'max_homebases', 'homebase_storage_quota',
].map((f) => `virtualserver_${f}`);

type Perms = Map<string, SnapshotPermValue>;
export interface SnapshotGroup { id: number; name: string; perms: Map<string, SnapshotPermValue> }
export interface SnapshotChannel { id: number; pid: number; order: number; fields: Record<string, string>; perms: Map<string, SnapshotPermValue> }
export interface ParsedSnapshot {
  version: string;
  /** virtualserver_unique_identifier: which server the ids are from. Never part of an answer. */
  uid: string;
  serverGroups: Map<number, SnapshotGroup>;
  channelGroups: Map<number, SnapshotGroup>;
  channels: Map<number, SnapshotChannel>;
  /** The settings in SERVER_FIELDS, as far as the snapshot names them. */
  server: Record<string, string>;
  /** Digests of every other server field that is not empty. */
  serverHidden: Record<string, string>;
  clients: Map<number, SnapshotClientRef>;
  /** sgid -> cldbids. */
  serverGroupMembers: Map<number, number[]>;
  /** cid -> cldbid -> cgid. In a snapshot of beta15, not in one of beta13.1 (measured). */
  channelGroupMembers: Map<number, Map<number, number>>;
  /** cldbid -> the client's own permissions. */
  clientPerms: Map<number, Perms>;
  /** cid -> cldbid -> the client's permissions in that channel. */
  channelClientPerms: Map<number, Map<number, Perms>>;
}

/** The text inside a snapshot, or a 400 saying why it is not one this version can read. */
export function decodeSnapshot(snapshot: { version?: unknown; data?: unknown; salt?: unknown }): { version: string; text: string } {
  if (!snapshot || typeof snapshot.data !== 'string' || snapshot.data === '' || (typeof snapshot.version !== 'string' && typeof snapshot.version !== 'number')) {
    throw new AppError(400, 'Not a server snapshot (version and data are missing)');
  }
  if (snapshot.salt) throw new AppError(400, 'This snapshot is protected with a password; it cannot be compared');
  const version = String(snapshot.version);
  if (!SUPPORTED_SNAPSHOT_VERSIONS.includes(version)) {
    throw new AppError(400, `Snapshot format version ${version} is not supported (supported: ${SUPPORTED_SNAPSHOT_VERSIONS.join(', ')})`);
  }
  let text: string;
  try {
    text = zlib.zstdDecompressSync(Buffer.from(snapshot.data, 'base64'), { maxOutputLength: MAX_TEXT_BYTES }).toString('utf8');
  } catch {
    throw new AppError(400, 'The snapshot data cannot be unpacked (damaged or cut off)');
  }
  return { version, text };
}

function permOf(kv: Record<string, string>): [string, SnapshotPermValue] | null {
  if (!kv.permid) return null;
  return [kv.permid, { value: Number(kv.permvalue ?? 0), negated: kv.permnegated === '1', skip: kv.permskip === '1' }];
}

/** The entry of a map, made on first use. */
function entry<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  if (!map.has(key)) map.set(key, make());
  return map.get(key)!;
}

/** What is compared, out of a snapshot's text; a 400 when its sections are not the known ones. */
export function parseSnapshotText(text: string, version = '3'): ParsedSnapshot {
  const missing = REQUIRED_MARKERS.filter((m) => !new RegExp(`(^|[ |])${m}([ |]|$)`).test(text));
  if (missing.length) throw new AppError(400, `The snapshot has an unknown layout (missing: ${missing.join(', ')})`);
  const out: ParsedSnapshot = {
    version, uid: '', serverGroups: new Map(), channelGroups: new Map(), channels: new Map(), server: {}, serverHidden: {}, clients: new Map(),
    serverGroupMembers: new Map(), channelGroupMembers: new Map(), clientPerms: new Map(), channelClientPerms: new Map(),
  };
  let relationsOf: 'serverGroups' | 'channelGroups' = 'serverGroups';
  const channelPerms = new Map<number, Map<string, SnapshotPermValue>>();
  type Section = 'server' | 'channels' | 'clients' | 'serverGroups' | 'channelGroups' | 'relations' | 'clientFlat' | 'channelFlat' | 'channelClientFlat' | 'apikeys' | 'other';
  let section: Section = 'server';
  let group: SnapshotGroup | null = null;
  // Owner ids stand in the first record of a run only; the records after it leave them out.
  let iid = 0;
  let id1 = 0;
  let id2 = 0;
  for (const record of text.split('|')) {
    const kv: Record<string, string> = {};
    for (const token of record.split(' ')) {
      if (!token) continue;
      const eq = token.indexOf('=');
      if (section === 'server' && token.startsWith('virtualserver_')) {
        const field = eq >= 0 ? token.slice(0, eq) : token;
        const value = eq >= 0 ? tsUnescape(token.slice(eq + 1)) : '';
        if (field === 'virtualserver_unique_identifier') out.uid = value;
        if (SERVER_FIELDS.includes(field)) out.server[field] = value;
        else if (value) out.serverHidden[field] = crypto.createHash('sha256').update(value).digest('hex');
        continue;
      }
      if (eq >= 0) { kv[token.slice(0, eq)] = tsUnescape(token.slice(eq + 1)); continue; }
      // A bare token: a section marker, or a field without value (empty) which changes nothing here.
      switch (token) {
        case 'begin_channels': section = 'channels'; break;
        case 'begin_clients': section = 'clients'; break;
        case 'server_groups': section = 'serverGroups'; group = null; break;
        case 'channel_groups': section = 'channelGroups'; group = null; break;
        case 'end_groups': if (section === 'serverGroups' || section === 'channelGroups') relationsOf = section; section = 'relations'; group = null; iid = 0; break;
        case 'client_flat': section = 'clientFlat'; break;
        case 'channel_flat': section = 'channelFlat'; break;
        case 'channel_client_flat': section = 'channelClientFlat'; break;
        case 'begin_apikeys': section = 'apikeys'; break;
        case 'end_channels': case 'end_clients': case 'end_relations': case 'end_flat': case 'end_permissions': case 'end_apikeys': section = 'other'; break;
      }
    }
    if (section === 'channels' && kv.channel_id !== undefined) {
      const fields: Record<string, string> = {};
      for (const f of CHANNEL_FIELDS) fields[f] = kv[f] ?? '';
      out.channels.set(Number(kv.channel_id), { id: Number(kv.channel_id), pid: Number(kv.channel_pid ?? 0), order: Number(kv.channel_order ?? 0), fields, perms: new Map() });
    } else if (section === 'serverGroups' || section === 'channelGroups') {
      if (kv.id !== undefined) {
        group = { id: Number(kv.id), name: kv.name ?? '', perms: new Map() };
        (section === 'serverGroups' ? out.serverGroups : out.channelGroups).set(group.id, group);
      }
      const perm = permOf(kv);
      if (perm && group) group.perms.set(perm[0], perm[1]);
    } else if (section === 'clients' && kv.client_id !== undefined) {
      const cldbid = Number(kv.client_id);
      out.clients.set(cldbid, { cldbid, uid: kv.client_unique_id || null, name: kv.client_nickname ?? '' });
    } else if (section === 'relations' && kv.cldbid !== undefined && kv.gid !== undefined) {
      if (kv.iid !== undefined) iid = Number(kv.iid);
      if (relationsOf === 'serverGroups') entry(out.serverGroupMembers, Number(kv.gid), () => []).push(Number(kv.cldbid));
      else entry(out.channelGroupMembers, iid, () => new Map()).set(Number(kv.cldbid), Number(kv.gid));
    } else if (section === 'clientFlat' || section === 'channelFlat' || section === 'channelClientFlat') {
      if (kv.id1 !== undefined) id1 = Number(kv.id1);
      if (kv.id2 !== undefined) id2 = Number(kv.id2);
      const perm = permOf(kv);
      if (!perm) continue;
      const perms: Perms = section === 'channelFlat' ? entry(channelPerms, id1, () => new Map())
        : section === 'clientFlat' ? entry(out.clientPerms, id1, () => new Map())
        : entry(entry(out.channelClientPerms, id1, () => new Map()), id2, () => new Map());
      perms.set(perm[0], perm[1]);
    }
  }
  // TeamSpeak keeps permissions of channels that are gone; only those of listed channels count.
  for (const [cid, perms] of channelPerms) {
    const channel = out.channels.get(cid);
    if (channel) channel.perms = perms;
  }
  return out;
}

/** Whether a snapshot is from another TeamSpeak server than the one with `uid`: then its ids mean nothing there. */
export const isForeign = (snap: ParsedSnapshot, uid: string): boolean => !!snap.uid && !!uid && snap.uid !== uid;

export function readSnapshot(snapshot: { version?: unknown; data?: unknown; salt?: unknown }): ParsedSnapshot {
  const { version, text } = decodeSnapshot(snapshot);
  return parseSnapshotText(text, version);
}

function samePerm(a: SnapshotPermValue, b: SnapshotPermValue): boolean {
  return a.value === b.value && a.negated === b.negated && a.skip === b.skip;
}

function permChanges(before: Perms, after: Perms): SnapshotPermChange[] {
  const out: SnapshotPermChange[] = [];
  for (const perm of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(perm) ?? null;
    const a = after.get(perm) ?? null;
    if (b && a && samePerm(a, b)) continue;
    out.push({ perm, before: b, after: a });
  }
  return out.sort((x, y) => x.perm.localeCompare(y.perm));
}

/** "Name (#id)", "" for id 0 (none, the top level), "#id" when this side does not list it. */
function label(name: string | undefined, id: number): string {
  if (!id) return '';
  return name === undefined ? `#${id}` : `${name} (#${id})`;
}

/** One object of one side in the form that is compared. */
interface Item {
  id: number;
  name: string;
  fields: Record<string, string>;
  /** What to show instead of a field's compared value (ids are compared, names are shown). */
  labels?: Record<string, string>;
  hidden?: Record<string, string>;
  perms: Perms;
  /** By client: the group held, compared by `group`, shown as `label`. */
  members?: Map<string, { client: SnapshotClientRef; group: string; label: string }>;
  client?: SnapshotClientRef;
}
type Items = Map<string, Item>;

/** Clients are matched by their UID: a client deleted and back again has a new database id. */
/** Without a UID only the database id is left; on two servers it is not the same client, so `side` keeps them apart. */
const clientKey = (c: SnapshotClientRef, side = '') => c.uid ?? `${side}#${c.cldbid}`;
const clientOf = (snap: ParsedSnapshot, cldbid: number): SnapshotClientRef => snap.clients.get(cldbid) ?? { cldbid, uid: null, name: `#${cldbid}` };

type Lists = 'serverGroups' | 'channelGroups' | 'channels';
/** What an object is matched by, for its id: the id itself, or on two servers the group's name or the channel's path. */
type KeyOf = (list: Lists, id: number) => string;

/** The names from the top level down to a channel. */
export function channelPath(snap: ParsedSnapshot, id: number): string[] {
  const path: string[] = [];
  for (let c = snap.channels.get(id); c && path.length < 1000; c = snap.channels.get(c.pid)) path.unshift(c.fields.channel_name);
  return path;
}

function keysByName(snap: ParsedSnapshot): KeyOf {
  const keys = { serverGroups: new Map<number, string>(), channelGroups: new Map<number, string>(), channels: new Map<number, string>() };
  for (const list of ['serverGroups', 'channelGroups', 'channels'] as const) {
    const taken = new Set<string>();
    for (const id of [...snap[list].keys()].sort((x, y) => x - y)) {
      // JSON keeps ["a / b"] and ["a","b"] apart. TeamSpeak refuses a taken name; should one be there twice, the first goes with the first.
      const name = JSON.stringify(list === 'channels' ? channelPath(snap, id) : snap[list].get(id)!.name);
      let key = name;
      for (let n = 2; taken.has(key); n++) key = `${name} ${n}`;
      taken.add(key);
      keys[list].set(id, key);
    }
  }
  return (list, id) => keys[list].get(id) ?? (id ? `#${id}` : '0');
}

/** Every compared object of one side, by the key it is matched with. */
function itemsOf(snap: ParsedSnapshot, withChannelMembers: boolean, byName: boolean, side: 'before' | 'after'): Record<SnapshotCompareKind, Items> {
  const keyOf = (c: SnapshotClientRef) => clientKey(c, byName ? side : '');
  const key: KeyOf = byName ? keysByName(snap) : (_list, id) => String(id);
  const groupName = (kind: 'serverGroups' | 'channelGroups', id: number) => label(snap[kind].get(id)?.name, id);
  const membersOf = (rows: Iterable<[number, number]>, kind: 'serverGroups' | 'channelGroups'): Item['members'] => new Map([...rows].map(([cldbid, group]) => {
    const client = clientOf(snap, cldbid);
    return [keyOf(client), { client, group: key(kind, group), label: groupName(kind, group) }];
  }));
  const defaults = ([['default_server_group', 'serverGroups'], ['default_channel_group', 'channelGroups'], ['default_channel_admin_group', 'channelGroups']] as const)
    .map(([f, kind]) => ({ field: `virtualserver_${f}`, kind, id: Number(snap.server[`virtualserver_${f}`] ?? 0) }));

  const server: Items = new Map([['0', {
    id: 0, name: snap.server.virtualserver_name ?? '', hidden: byName ? {} : snap.serverHidden, perms: new Map(),
    fields: { ...snap.server, ...Object.fromEntries(defaults.filter((d) => d.field in snap.server).map((d) => [d.field, key(d.kind, d.id)])) },
    labels: Object.fromEntries(defaults.map((d) => [d.field, groupName(d.kind, d.id)])),
  }]]);
  const groups = (kind: 'serverGroups' | 'channelGroups'): Items => new Map([...snap[kind].values()].map((g) => [key(kind, g.id), {
    id: g.id, name: g.name, fields: { name: g.name }, perms: g.perms,
    members: kind === 'serverGroups' ? membersOf((snap.serverGroupMembers.get(g.id) ?? []).map((c) => [c, g.id]), kind) : undefined,
  }]));
  const channelName = (id: number) => label(snap.channels.get(id)?.fields.channel_name, id);
  // Its path tells channels of the same name apart where the ids cannot.
  const shownName = (c: SnapshotChannel) => (byName ? channelPath(snap, c.id).join(' / ') : c.fields.channel_name);
  // On one server parent and position (the channel it sorts below) are compared as ids, so renaming a neighbour changes nothing here.
  const channel: Items = new Map([...snap.channels.values()].map((c) => [key('channels', c.id), {
    id: c.id, name: shownName(c), perms: c.perms,
    fields: { parent: key('channels', c.pid), below: key('channels', c.order), ...c.fields },
    labels: { parent: channelName(c.pid), below: channelName(c.order) },
    members: withChannelMembers ? membersOf(snap.channelGroupMembers.get(c.id) ?? [], 'channelGroups') : undefined,
  }]));
  const client: Items = new Map([...snap.clientPerms].map(([cldbid, perms]) => {
    const c = clientOf(snap, cldbid);
    return [keyOf(c), { id: cldbid, name: c.name, fields: {}, perms, client: c }];
  }));
  const channelClient: Items = new Map();
  for (const [cid, clients] of snap.channelClientPerms) {
    const ch = snap.channels.get(cid);
    // Like the permissions of a channel that is gone, those of its clients do not count.
    if (!ch) continue;
    for (const [cldbid, perms] of clients) {
      const c = clientOf(snap, cldbid);
      channelClient.set(`${key('channels', cid)}/${keyOf(c)}`, { id: cid, name: shownName(ch), fields: {}, perms, client: c });
    }
  }
  return { server, serverGroup: groups('serverGroups'), channelGroup: groups('channelGroups'), channel, client, channelClient };
}

/**
 * Clients without a permission are not in a side's items. One the other side has permissions for, and
 * this side knows (its channel too), is added with none: its permissions were given or taken, the
 * client itself is no difference.
 */
function addKnownClients(items: Items, other: Items, snap: ParsedSnapshot, channels?: Items) {
  const byUid = new Map([...snap.clients.values()].flatMap((c) => (c.uid ? [[c.uid, c] as const] : [])));
  for (const [key, item] of other) {
    if (items.has(key)) continue;
    const client = byUid.get(item.client!.uid ?? '');
    if (!client) continue;
    // The key of a client in a channel is "<channel's key>/<client's key>".
    const channel = channels?.get(key.slice(0, -clientKey(client).length - 1));
    if (channels && !channel) continue;
    items.set(key, { id: channel?.id ?? client.cldbid, name: channel?.name ?? client.name, fields: {}, perms: new Map(), client });
  }
}

function fieldChanges(b: Item | undefined, a: Item | undefined): SnapshotFieldChange[] {
  const out: SnapshotFieldChange[] = [];
  const shown = (o: Item | undefined, field: string) => o?.labels?.[field] ?? o?.fields[field] ?? null;
  for (const field of new Set([...Object.keys(b?.fields ?? {}), ...Object.keys(a?.fields ?? {})])) {
    const vb = b?.fields[field] ?? '';
    const va = a?.fields[field] ?? '';
    // A new or removed object lists only the fields that carry something.
    if (b && a ? vb === va : !(vb || va) || ((vb || va) === '0' && (field === 'parent' || field === 'below'))) continue;
    out.push({ field, before: shown(b, field), after: shown(a, field) });
  }
  if (b && a) {
    for (const field of [...new Set([...Object.keys(b.hidden ?? {}), ...Object.keys(a.hidden ?? {})])].sort((x, y) => x.localeCompare(y))) {
      if (b.hidden?.[field] !== a.hidden?.[field]) out.push({ field, before: null, after: null, hidden: true });
    }
  }
  return out;
}

function memberChanges(b: Item | undefined, a: Item | undefined, known: { before: Set<string>; after: Set<string> }): SnapshotMemberChange[] {
  const out: SnapshotMemberChange[] = [];
  for (const key of new Set([...(b?.members?.keys() ?? []), ...(a?.members?.keys() ?? [])])) {
    const mb = b?.members?.get(key);
    const ma = a?.members?.get(key);
    if (mb?.group === ma?.group) continue;
    const onlyIn = !ma && !known.after.has(key) ? 'before' as const : !mb && !known.before.has(key) ? 'after' as const : undefined;
    out.push({ client: (ma ?? mb)!.client, before: mb?.label ?? null, after: ma?.label ?? null, ...(onlyIn ? { onlyIn } : {}) });
  }
  return out.sort((x, y) => x.client.name.localeCompare(y.client.name) || x.client.cldbid - y.client.cldbid);
}

/**
 * What differs between `before` (the snapshot) and `after` (the live server). Groups and channels are
 * matched by id - a group deleted and made again under the same name is one removed and one added
 * object -, on two servers by name (then a renamed one is), clients by their UID. Sorted by kind, then
 * id or name, so the same two snapshots always give the same list; clients that only one side knows
 * come after the others of their kind. `otherServer`: the caller knows that these are two servers; one
 * that was set up from the other's snapshot has the same unique id.
 */
export function compareSnapshots(before: ParsedSnapshot, after: ParsedSnapshot, otherServer = false): SnapshotCompareResult {
  const byName = otherServer || isForeign(before, after.uid);
  const rows = (snap: ParsedSnapshot) => [...snap.channelGroupMembers].reduce((n, [cid, m]) => n + (snap.channels.has(cid) ? m.size : 0), 0);
  const [rowsBefore, rowsAfter] = [rows(before), rows(after)];
  const oneSided = !rowsBefore !== !rowsAfter;
  const b = itemsOf(before, !oneSided, byName, 'before');
  const a = itemsOf(after, !oneSided, byName, 'after');
  addKnownClients(b.client, a.client, before);
  addKnownClients(a.client, b.client, after);
  addKnownClients(b.channelClient, a.channelClient, before, b.channel);
  addKnownClients(a.channelClient, b.channelClient, after, a.channel);

  const known = { before: new Set([...before.clients.values()].map((c) => clientKey(c, byName ? 'before' : ''))), after: new Set([...after.clients.values()].map((c) => clientKey(c, byName ? 'after' : ''))) };
  const objects: SnapshotObjectDiff[] = [];
  const compare = (kind: SnapshotCompareKind): SnapshotCompareCounts => {
    const counts: SnapshotCompareCounts = { added: 0, removed: 0, changed: 0, unchanged: 0 };
    const found: SnapshotObjectDiff[] = [];
    for (const key of new Set([...b[kind].keys(), ...a[kind].keys()])) {
      const ob = b[kind].get(key);
      const oa = a[kind].get(key);
      const fields = fieldChanges(ob, oa);
      const perms = permChanges(ob?.perms ?? new Map(), oa?.perms ?? new Map());
      const members = memberChanges(ob, oa, known);
      const status = !ob ? 'added' : !oa ? 'removed' : fields.length || perms.length || members.length ? 'changed' : null;
      if (!status) { counts.unchanged++; continue; }
      counts[status]++;
      const { id, name, client } = (oa ?? ob)!;
      const idBefore = byName && ob && oa && ob.id !== oa.id ? { idBefore: ob.id } : {};
      found.push({ kind, id, ...idBefore, name, status, fields, perms, members, ...(client ? { client } : {}) });
    }
    const unmatched = (o: SnapshotObjectDiff) => Number(!!o.client && o.status !== 'changed');
    objects.push(...found.sort((x, y) => unmatched(x) - unmatched(y) || (byName ? x.name.localeCompare(y.name) : 0) || x.id - y.id || (x.client?.cldbid ?? 0) - (y.client?.cldbid ?? 0)));
    return counts;
  };
  const counts = {
    server: compare('server'), serverGroup: compare('serverGroup'), channelGroup: compare('channelGroup'),
    channel: compare('channel'), client: compare('client'), channelClient: compare('channelClient'),
  };
  return {
    formatVersion: after.version, matchedBy: byName ? 'name' : 'id', objects, counts,
    ...(oneSided ? { channelGroupMembersOnlyIn: rowsBefore ? { side: 'before' as const, count: rowsBefore } : { side: 'after' as const, count: rowsAfter } } : {}),
  };
}
