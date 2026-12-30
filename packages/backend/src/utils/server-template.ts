// Server templates (#707): a snapshot without clients, secrets and ids as a file, and that file on an
// empty virtual server. What is missing there is created like in a migration (snapshot-migration.ts);
// a group or channel of the same name is set to what the template says (snapshot-reset.ts).
import crypto from 'node:crypto';
import {
  CHANNEL_NAME_MAX, checkFlowTemplate, FLOW_TEMPLATE_OBJECT_TYPES, flowTemplateWarnings, getConfigPath, GROUP_NAME_MAX, SERVER_TEMPLATE_FIRST_REF, SERVER_TEMPLATE_FORMAT,
  SERVER_TEMPLATE_FORMAT_VERSION, setConfigPath, switchFlowIds, templateNodes, templateToFlowData, withoutUrlSecrets,
} from '@ts6/common';
import type {
  FlowTemplateFile, FlowTemplateTarget, IdPlaceType, ServerTemplateApplyResult, ServerTemplateChange, ServerTemplateChannel, ServerTemplateExport, ServerTemplateFile, ServerTemplateGroup,
  ServerTemplateMode, ServerTemplatePerms, SnapshotMigrateChannelChoice, SnapshotObjectKind, SnapshotPermValue, SnapshotResetChoice, SnapshotRestoreOutcome,
} from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../middleware/error-handler.js';
import { channelPath, SERVER_FIELDS, type ParsedSnapshot, type SnapshotChannel, type SnapshotGroup } from './ts-snapshot.js';
import type { QueryClient } from './id-references.js';
import { isStopped, messageOf } from './snapshot-restore.js';
import { atDefault, CHANNEL_CREATE_FIELDS, snapshotOrder } from './snapshot-restore-channels.js';
import { migrate } from './snapshot-migration.js';
import { resetItems } from './snapshot-reset.js';

const KINDS = ['serverGroup', 'channelGroup', 'channel'] as const;
const LIST = { serverGroup: 'serverGroups', channelGroup: 'channelGroups', channel: 'channels' } as const;
const FLOW_TYPE: Record<SnapshotObjectKind, IdPlaceType> = { serverGroup: 'servergroup', channelGroup: 'channelgroup', channel: 'channel' };
const DEFAULT_GROUPS = [
  ['defaultServerGroup', 'virtualserver_default_server_group', 'serverGroup'],
  ['defaultChannelGroup', 'virtualserver_default_channel_group', 'channelGroup'],
  ['defaultChannelAdminGroup', 'virtualserver_default_channel_admin_group', 'channelGroup'],
] as const;

/** What names this one server, an id on it, or cannot be set (nickname and flag_password, measured on 6.0.0-beta15). */
const NOT_IN_TEMPLATE = new Set(['name', 'name_phonetic', 'nickname', 'flag_password', 'icon_id'].map((f) => `virtualserver_${f}`).concat(DEFAULT_GROUPS.map(([, field]) => field)));
const SETTINGS = SERVER_FIELDS.filter((f) => !NOT_IN_TEMPLATE.has(f));
const SERVER_TEXTS = ['virtualserver_welcomemessage', 'virtualserver_hostmessage'];
const isAddress = (field: string) => /_url$/.test(field);
const CHANNEL_TEXTS: readonly string[] = ['channel_topic', 'channel_description', 'channel_name_phonetic', 'channel_banner_gfx_url'];
const ICON = 'i_icon_id';
/** Icons 100 to 600 are TeamSpeak's own; any other number names a picture that only this server has. */
const ownIcon = (value: number) => value < 0 || value >= 1000;

/** Settings of flow nodes that hold a number of this manager or TeamSpeak server which a template cannot translate. */
const LOCAL_NUMBERS: Record<string, string[]> = {
  action_voicePlay: ['songId', 'playlistId', 'radioStationId'], action_rankBonus: ['clientDbId'], trigger_support: ['queueId'], action_supportEnqueue: ['queueId'],
  action_webquery: ['params.cldbid', 'params.tcldbid'],
};
/** A client's unique id, as TeamSpeak 6 writes it (44 characters) and as TeamSpeak 3 did (28). */
const CLIENT_UID = /(?<![A-Za-z0-9+])(?:[A-Za-z0-9+/]{43}|[A-Za-z0-9+/]{27})=(?![A-Za-z0-9+/=])/g;

/** Empties what names one client, song, radio station or queue (in place), and lists it with the settings to fill in again. */
export function withoutLocalNumbers(file: FlowTemplateFile): void {
  const emptied = (node: string, field: string) => { if (!file.secrets.some((s) => s.node === node && s.field === field)) file.secrets.push({ node, field }); };
  for (const n of templateNodes(file)) {
    for (const field of LOCAL_NUMBERS[n.type] ?? []) {
      const value = String(getConfigPath(n.config, field) ?? '');
      if (value !== '' && !value.includes('{{')) { setConfigPath(n.config, field, ''); emptied(n.id, field); }
    }
    const walk = (obj: Record<string, unknown>, prefix: string) => {
      for (const [key, value] of Object.entries(obj)) {
        if (value !== null && typeof value === 'object') { walk(value as Record<string, unknown>, `${prefix}${key}.`); continue; }
        if (typeof value !== 'string') continue;
        // Not simply emptied: a filter or condition without the id could then apply to everybody.
        let cleaned = value.replace(CLIENT_UID, 'CLIENT_UID');
        if (n.type === 'action_webquery' && key === 'command') cleaned = cleaned.replace(/(\st?cldbid=)\d+/g, '$1');
        if (cleaned !== value) { obj[key] = cleaned; emptied(n.id, prefix + key); }
      }
    };
    walk(n.config, '');
  }
}

const LOCAL = '(?:client|channelid|ts3file|ts3image):\\/\\/';
/** Links to a client, a channel or a file mean something on this server only; what they were called stays. */
function withoutLocalLinks(text: string): { text: string; links: number } {
  let links = 0;
  const label = (_all: string, name = '') => { links++; return name; };
  const out = text
    .replace(new RegExp(`\\[url=["']?${LOCAL}[^\\]]*\\]([^[]*)\\[\\/url\\]`, 'gi'), label)
    .replace(new RegExp(`!\\[[^[\\]]*\\]\\(${LOCAL}[^)]*\\)`, 'gi'), () => label(''))
    .replace(new RegExp(`\\[([^[\\]]*)\\]\\(${LOCAL}[^)]*\\)`, 'gi'), label)
    .replace(new RegExp(`\\[(?:img|url)\\]${LOCAL}[^[]*\\[\\/(?:img|url)\\]`, 'gi'), () => label(''))
    .replace(new RegExp(`${LOCAL}[^\\s\\])]*`, 'gi'), () => label(''));
  return { text: out, links };
}

/** `flows`: the flows as they are; `asTemplate` builds a file after `prepare` has put refs in place of the ids. */
export async function exportServerTemplate(
  snap: ParsedSnapshot, name: string, withServer: boolean,
  flows: Array<{ name: string; asTemplate: (prepare: (flowData: any) => void) => Promise<FlowTemplateFile> }>,
): Promise<ServerTemplateExport> {
  const icons = new Set<number>();
  let banners = 0;
  let links = 0;
  const cleanAddress = (url: string) => {
    if (/^https?:\/\//i.test(url) || url === '') return withoutUrlSecrets(url);
    banners++;
    return '';
  };
  const cleanText = (text: string) => { const r = withoutLocalLinks(text); links += r.links; return r.text; };
  const permsOf = (perms: Map<string, SnapshotPermValue>): ServerTemplatePerms => {
    const out: ServerTemplatePerms = {};
    for (const [perm, v] of perms) {
      if (perm === ICON && ownIcon(v.value)) { icons.add(v.value); continue; }
      out[perm] = v.negated || v.skip ? { value: v.value, ...(v.negated ? { negated: true } : {}), ...(v.skip ? { skip: true } : {}) } : v.value;
    }
    return out;
  };

  // Channels from the top down, siblings in their order: the file needs no position besides.
  const channelIds: number[] = [];
  const walk = (pid: number) => {
    for (const id of snapshotOrder(snap, [...snap.channels.values()].filter((c) => c.pid === pid).map((c) => c.id))) { channelIds.push(id); walk(id); }
  };
  walk(0);
  const refsOf = (ids: Iterable<number>) => new Map([...ids].map((id, i) => [id, SERVER_TEMPLATE_FIRST_REF + i]));
  const refs = { serverGroup: refsOf(snap.serverGroups.keys()), channelGroup: refsOf(snap.channelGroups.keys()), channel: refsOf(channelIds) };
  const groups = (kind: 'serverGroup' | 'channelGroup'): ServerTemplateGroup[] => [...snap[LIST[kind]].values()].map((g) => ({ ref: refs[kind].get(g.id)!, name: g.name, perms: permsOf(g.perms) }));

  const template: ServerTemplateFile = {
    format: SERVER_TEMPLATE_FORMAT, formatVersion: SERVER_TEMPLATE_FORMAT_VERSION, name: name.slice(0, 100),
    serverGroups: groups('serverGroup'), channelGroups: groups('channelGroup'),
    channels: channelIds.map((id): ServerTemplateChannel => {
      const c = snap.channels.get(id)!;
      const fields: Record<string, string> = { channel_name: c.fields.channel_name };
      for (const f of CHANNEL_CREATE_FIELDS) {
        // Managers up to backend 4.41 refuse a file with this setting, so it is only named where it says something.
        if (f === 'channel_storage_quota' && atDefault(c.fields, f)) continue;
        const value = f === 'channel_banner_gfx_url' ? cleanAddress(c.fields[f]) : cleanText(c.fields[f]);
        if (value !== '') fields[f] = value;
      }
      return {
        ref: refs.channel.get(id)!, parent: refs.channel.get(c.pid) ?? 0, fields, perms: permsOf(c.perms),
        ...(c.fields.channel_flag_password === '1' ? { password: true } : {}), ...(c.fields.channel_flag_default === '1' ? { default: true } : {}),
      };
    }),
  };
  if (withServer) {
    const settings = Object.fromEntries(SETTINGS.filter((f) => f in snap.server).map((f) => [f, isAddress(f) ? cleanAddress(snap.server[f]) : SERVER_TEXTS.includes(f) ? cleanText(snap.server[f]) : snap.server[f]]));
    template.server = { settings };
    for (const [key, field, kind] of DEFAULT_GROUPS) { const ref = refs[kind].get(Number(snap.server[field])); if (ref) template.server[key] = ref; }
  }

  const leftFlows: ServerTemplateExport['leftOut']['flows'] = [];
  for (const flow of flows) {
    const file = await flow.asTemplate((flowData) => { for (const kind of KINDS) switchFlowIds(flowData, FLOW_TYPE[kind], refs[kind]); });
    // The refs stand in the inputs; an id that is left names something that is gone, or a music bot of this server.
    const nodes = new Map(templateNodes(file).map((n) => [n.id, n]));
    for (const input of file.inputs) {
      if (!FLOW_TEMPLATE_OBJECT_TYPES.includes(input.type)) continue;
      const known = (input.default ?? '').split(',').filter((v) => Number(v) >= SERVER_TEMPLATE_FIRST_REF);
      if (known.length) input.default = known.join(','); else delete input.default;
      for (const t of input.targets) setConfigPath(nodes.get(t.node)!.config, t.field, '');
    }
    withoutLocalNumbers(file);
    const check = checkFlowTemplate(file);
    if (check.ok) (template.flows ??= []).push(file); else leftFlows.push({ name: flow.name, reason: check.errors[0] });
  }

  const sum = (sizes: number[]) => sizes.reduce((n, x) => n + x, 0);
  return {
    template,
    leftOut: {
      members: sum([...snap.serverGroupMembers.values()].map((m) => m.length)),
      channelMembers: sum([...snap.channelGroupMembers.values()].map((m) => m.size)),
      clientPermissions: snap.clientPerms.size + sum([...snap.channelClientPerms.values()].map((m) => m.size)),
      passwords: template.channels.filter((c) => c.password).length,
      icons: icons.size, banners, links, flows: leftFlows,
    },
  };
}

/**
 * One group, or one channel with everything below it, as a file of its own for the template library (#714).
 * Null when the snapshot does not have it. No channel is the default one: that is up to the server it comes to.
 */
export async function objectTemplate(snap: ParsedSnapshot, kind: SnapshotObjectKind, id: number): Promise<ServerTemplateFile | null> {
  const part: ParsedSnapshot = { ...snap, serverGroups: new Map(), channelGroups: new Map(), channels: new Map() };
  if (kind !== 'channel') {
    const group = snap[LIST[kind]].get(id);
    if (!group) return null;
    part[LIST[kind]].set(id, group);
    return (await exportServerTemplate(part, group.name, false, [])).template;
  }
  const root = snap.channels.get(id);
  if (!root) return null;
  const below = new Map<number, SnapshotChannel[]>();
  for (const c of snap.channels.values()) below.set(c.pid, [...below.get(c.pid) ?? [], c]);
  const take = (c: SnapshotChannel, pid: number) => {
    part.channels.set(c.id, { ...c, pid, fields: { ...c.fields, channel_flag_default: '0' } });
    for (const sub of below.get(c.id) ?? []) take(sub, c.id);
  };
  take(root, 0);
  return (await exportServerTemplate(part, root.fields.channel_name, false, [])).template;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v: unknown, max: number) => typeof v === 'string' && v.length <= max;
/** Why it is not a saved music bot; its settings are checked where a bot is made of them (music-bots.routes.ts). */
function musicBotProblem(b: unknown): string | null {
  if (!isObj(b) || !isText(b.name, 100) || !(b.name as string).trim()) return 'the name must have 1-100 characters.';
  if (!isObj(b.settings)) return 'the settings are missing.';
  const { station: s, avatar: a } = b;
  if (s !== null && !(isObj(s) && isText(s.name, 500) && isText(s.url, 2000) && [s.genre, s.imageUrl].every((v) => v === null || isText(v, 2000)))) return 'the radio station is not valid.';
  if (a !== null && !(isObj(a) && isText(a.mimeType, 100) && typeof a.base64 === 'string')) return 'the picture is not valid.';
  return null;
}
const isInt = (v: unknown): v is number => Number.isInteger(v) && Math.abs(v as number) <= 0xffffffff;
/** More than any real server has; keeps a made-up file from running for hours. */
const LIMIT = { groups: 500, channels: 5000, flows: 200, musicBots: 100, text: 20_000 };

/** The file, or a 400 naming what is wrong with it: it may come from anybody. */
export function readServerTemplate(raw: unknown): ServerTemplateFile {
  const errors: string[] = [];
  const fail = () => { throw new AppError(400, 'The file is not a valid server template', errors.slice(0, 10).join(' '), 'TEMPLATE_INVALID'); };
  if (!isObj(raw) || raw.format !== SERVER_TEMPLATE_FORMAT) { errors.push(`"format" must be "${SERVER_TEMPLATE_FORMAT}".`); return fail(); }
  if (raw.formatVersion !== SERVER_TEMPLATE_FORMAT_VERSION) { errors.push(`The file has format version ${String(raw.formatVersion)}; this manager reads version ${SERVER_TEMPLATE_FORMAT_VERSION}.`); return fail(); }
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 100) errors.push('"name" must be a text of 1-100 characters.');

  const texts = (where: string, fields: unknown, allowed: readonly string[]) => {
    if (!isObj(fields)) { errors.push(`${where}: the settings are missing.`); return; }
    for (const [key, value] of Object.entries(fields)) {
      if (!allowed.includes(key)) errors.push(`${where}: unknown setting "${key.slice(0, 60)}".`);
      else if (typeof value !== 'string' || value.length > LIMIT.text) errors.push(`${where}: "${key}" must be a text.`);
    }
  };
  const perms = (where: string, value: unknown) => {
    if (!isObj(value)) { errors.push(`${where}: "perms" is missing.`); return; }
    for (const [perm, v] of Object.entries(value)) {
      if (!/^[bi]_[a-z0-9_]{1,100}$/.test(perm) || !isInt(isObj(v) ? v.value : v)) errors.push(`${where}: the permission "${perm.slice(0, 60)}" is not valid.`);
    }
  };
  /** Checks what groups and channels have in common and returns the refs. */
  const objects = (key: 'serverGroups' | 'channelGroups' | 'channels', max: number, nameMax: number, nameOf: (o: any) => unknown, more?: (o: any, where: string, refs: Set<number>) => string): Set<number> => {
    const refs = new Set<number>();
    const names = new Set<string>();
    const list = raw[key];
    if (!Array.isArray(list) || list.length > max) { errors.push(`"${key}" must be a list of at most ${max}.`); return refs; }
    list.forEach((o, i) => {
      const where = `${key} ${i + 1}`;
      if (!isObj(o)) { errors.push(`${where} is not an object.`); return; }
      const name = nameOf(o);
      if (typeof name !== 'string' || !name.trim() || [...name].length > nameMax) errors.push(`${where}: the name must have 1-${nameMax} characters.`);
      if (!isInt(o.ref) || o.ref < SERVER_TEMPLATE_FIRST_REF || refs.has(o.ref)) errors.push(`${where}: "ref" must be a number of its own from ${SERVER_TEMPLATE_FIRST_REF}.`);
      perms(where, o.perms);
      const path = `${more?.(o, where, refs) ?? ''}/${String(name)}`;
      if (names.has(path)) errors.push(`${where}: the name "${String(name).slice(0, 60)}" is there twice.`);
      names.add(path);
      refs.add(o.ref as number);
    });
    return refs;
  };
  const serverGroups = objects('serverGroups', LIMIT.groups, GROUP_NAME_MAX, (g) => g.name);
  const channelGroups = objects('channelGroups', LIMIT.groups, GROUP_NAME_MAX, (g) => g.name);
  objects('channels', LIMIT.channels, CHANNEL_NAME_MAX, (c) => c.fields?.channel_name, (c, where, refs) => {
    texts(where, c.fields, ['channel_name', ...CHANNEL_CREATE_FIELDS]);
    if (c.parent !== 0 && !refs.has(c.parent)) errors.push(`${where}: the channel above it must stand before it.`);
    return String(c.parent);
  });
  if (raw.server !== undefined) {
    if (!isObj(raw.server)) errors.push('"server" must be an object.');
    else {
      texts('server', raw.server.settings, SETTINGS);
      for (const [key, , kind] of DEFAULT_GROUPS) {
        const ref = raw.server[key];
        if (ref !== undefined && !(kind === 'serverGroup' ? serverGroups : channelGroups).has(ref as number)) errors.push(`server: "${key}" names a group that is not in the file.`);
      }
    }
  }
  if (raw.flows !== undefined) {
    if (!Array.isArray(raw.flows) || raw.flows.length > LIMIT.flows) errors.push(`"flows" must be a list of at most ${LIMIT.flows}.`);
    else raw.flows.forEach((f, i) => { const check = checkFlowTemplate(f); if (!check.ok) errors.push(`flows ${i + 1}: ${check.errors[0]}`); });
  }
  if (raw.musicBots !== undefined) {
    if (!Array.isArray(raw.musicBots) || raw.musicBots.length > LIMIT.musicBots) errors.push(`"musicBots" must be a list of at most ${LIMIT.musicBots}.`);
    else raw.musicBots.forEach((b, i) => { const problem = musicBotProblem(b); if (problem) errors.push(`musicBots ${i + 1}: ${problem}`); });
  }
  if (errors.length) fail();
  return raw as unknown as ServerTemplateFile;
}

/** The template in the form that restore, migration and reset work with; its refs are the ids. */
export function templateSnapshot(template: ServerTemplateFile): ParsedSnapshot {
  const perms = (p: ServerTemplatePerms) => new Map(Object.entries(p).map(([perm, v]): [string, SnapshotPermValue] => (typeof v === 'number'
    ? [perm, { value: v, negated: false, skip: false }] : [perm, { value: v.value, negated: v.negated === true, skip: v.skip === true }])));
  const groups = (list: ServerTemplateGroup[]) => new Map(list.map((g): [number, SnapshotGroup] => [g.ref, { id: g.ref, name: g.name, perms: perms(g.perms) }]));
  const above = new Map<number, number>();
  const channels = new Map(template.channels.map((c): [number, SnapshotChannel] => {
    const order = above.get(c.parent) ?? 0;
    above.set(c.parent, c.ref);
    const fields: Record<string, string> = { ...Object.fromEntries(CHANNEL_CREATE_FIELDS.map((f) => [f, ''])), ...c.fields, channel_flag_password: c.password ? '1' : '0', channel_flag_default: c.default ? '1' : '0' };
    // As when it is created: a channel is never made temporary, TeamSpeak would delete it once it is empty.
    if (fields.channel_flag_semi_permanent !== '1') fields.channel_flag_permanent = '1';
    return [c.ref, { id: c.ref, pid: c.parent, order, fields, perms: perms(c.perms) }];
  }));
  return {
    version: '3', uid: '', server: { virtualserver_name: template.name }, serverHidden: {}, serverGroups: groups(template.serverGroups), channelGroups: groups(template.channelGroups), channels,
    clients: new Map(), serverGroupMembers: new Map(), channelGroupMembers: new Map(), clientPerms: new Map(), channelClientPerms: new Map(),
  };
}

type Ids = Record<SnapshotObjectKind, Map<number, number>>;
const nameIn = (snap: ParsedSnapshot, kind: SnapshotObjectKind, id: number) => (kind === 'channel' ? snap.channels.get(id)?.fields.channel_name : snap[LIST[kind]].get(id)?.name) ?? '';
const keyIn = (snap: ParsedSnapshot, kind: SnapshotObjectKind, id: number) => (kind === 'channel' ? JSON.stringify(channelPath(snap, id)) : nameIn(snap, kind, id));

/** Which group or channel on the server each one of the template is: what it was created as, else the one of its name. */
function idsOn(live: ParsedSnapshot, snap: ParsedSnapshot, outcomes: SnapshotRestoreOutcome[]): Ids {
  const ids: Ids = { serverGroup: new Map(), channelGroup: new Map(), channel: new Map() };
  for (const kind of KINDS) {
    const byName = new Map([...live[LIST[kind]].keys()].map((id) => [keyIn(live, kind, id), id]));
    for (const ref of snap[LIST[kind]].keys()) {
      const id = outcomes.find((o) => o.kind === kind && o.oldId === ref)?.newId ?? byName.get(keyIn(snap, kind, ref));
      if (id !== undefined) ids[kind].set(ref, id);
    }
  }
  return ids;
}

/** What to set on the groups and channels that were there before, named by their id on the server. */
function differences(live: ParsedSnapshot, snap: ParsedSnapshot, ids: Ids, created: Set<string>): { target: ParsedSnapshot; choices: SnapshotResetChoice[] } {
  const target: ParsedSnapshot = { ...snap, serverGroups: new Map(), channelGroups: new Map(), channels: new Map() };
  const choices: SnapshotResetChoice[] = [];
  for (const kind of KINDS) {
    for (const [ref, id] of ids[kind]) {
      const want = snap[LIST[kind]].get(ref)!;
      const has = live[LIST[kind]].get(id);
      if (!has || created.has(`${kind}:${ref}`)) continue;
      (target[LIST[kind]] as Map<number, unknown>).set(id, { ...want, id });
      const perms = [...new Set([...want.perms.keys(), ...has.perms.keys()])].filter((perm) => {
        const [w, h] = [want.perms.get(perm), has.perms.get(perm)];
        if (!w) return perm !== ICON; // the template never says that there was a picture of its own
        // Only server groups have the two flags; the other ones ignore them.
        return w.value !== h?.value || (kind === 'serverGroup' && (w.negated !== h.negated || w.skip !== h.skip));
      });
      const fields = kind !== 'channel' ? [] : CHANNEL_CREATE_FIELDS.filter((f) => {
        const [w, h] = [(want as SnapshotChannel).fields, (has as SnapshotChannel).fields];
        return w[f] !== h[f] && (w[f] !== '' || CHANNEL_TEXTS.includes(f)) && !(atDefault(w, f) && atDefault(h, f));
      });
      if (perms.length || fields.length) choices.push({ kind, id, perms, fields });
    }
  }
  return { target, choices };
}

type Applied = Pick<ServerTemplateApplyResult, 'outcomes' | 'changes' | 'passwords' | 'stopped'>;
/** Tells one template from another, and from what it was before. */
export const templateHash = (template: ServerTemplateFile) => crypto.createHash('sha256').update(JSON.stringify(template)).digest('hex').slice(0, 16);
export interface ApplyOptions { dryRun: boolean; username: string; server: boolean; mode?: ServerTemplateMode; channels?: SnapshotMigrateChannelChoice[] }

/**
 * Previews (dryRun) or puts a template on a virtual server: creates what is missing, sets the same-named rest to
 * what the template says, then the default channel, the order, and the server's settings when wanted. What the template
 * does not have stays, and keeps its place where it can. `live` reads the server as it is now. Flows come after, they need `ids`.
 */
export async function applyServerTemplate(
  client: QueryClient, prisma: PrismaClient, configId: number, sid: number, template: ServerTemplateFile, live: () => Promise<ParsedSnapshot>, opts: ApplyOptions,
): Promise<{ result: Applied; ids: Ids; snap: ParsedSnapshot; aligned: Array<Pick<SnapshotChannel, 'perms'>> }> {
  const snap = templateSnapshot(template);
  let now = await live();
  const known = new Set([...snap.channels.keys()].map((id) => keyIn(snap, 'channel', id)));
  // Besides the template only the channel that every server has: a template with a default channel of its own goes above it.
  const spare = template.channels.some((c) => c.default) ? 1 : 0;
  const empty = [...now.channels.keys()].filter((id) => !known.has(keyIn(now, 'channel', id))).length <= spare;
  const full = opts.mode !== 'add';

  // By the hash a second run finds what the first one created, also when it was renamed since.
  let stopped: string | undefined;
  const onStopped = (message: string) => { stopped = message; };
  const outcomes = await migrate(client, prisma, configId, sid, snap, { channels: opts.channels }, { dryRun: opts.dryRun, username: opts.username, from: `template:${templateHash(template)}`, append: !empty, onStopped });
  const changes: ServerTemplateChange[] = [];
  let ids = idsOn(now, snap, outcomes);
  const lockedOnServer = (ref: number) => now.channels.get(ids.channel.get(ref) ?? 0)?.fields.channel_flag_password === '1';
  const ready = new Set(outcomes.filter((o) => o.kind === 'channel' && (o.status === 'ready' || o.status === 'created')).map((o) => o.oldId));
  // One that is there without a password would stay open; one that has a password keeps it.
  const passwords = template.channels.filter((c) => c.password && (ready.has(c.ref) || (full && ids.channel.has(c.ref) && !lockedOnServer(c.ref)))).map((c) => c.ref);
  const result: Applied = { outcomes, changes, passwords };
  let aligned: Array<Pick<SnapshotChannel, 'perms'>> = [];

  // Asking on would only make it worse, and what belongs to things that are missing now comes with the next run.
  if (stopped !== undefined) return { result: { ...result, stopped }, ids, snap, aligned };

  /** One command of its own; `to` is what the line shows. */
  const set = async (line: Pick<ServerTemplateChange, 'kind' | 'id' | 'name' | 'key'>, to: string, command: string, params: Record<string, unknown>) => {
    const change = { ...line, item: 'field' as const, to };
    if (opts.dryRun) { changes.push({ ...change, status: 'ready' }); return; }
    try { await client.execute(sid, command, params); changes.push({ ...change, status: 'ok' }); } catch (err) {
      changes.push({ ...change, status: 'failed', message: messageOf(err) });
      if (isStopped(err)) throw err; // asking on only makes it worse
    }
  };
  try {
    if (!opts.dryRun) { now = await live(); ids = idsOn(now, snap, outcomes); }
    const { target, choices } = !full ? { target: now, choices: [] } : differences(now, snap, ids, new Set(outcomes.filter((o) => o.status === 'created').map((o) => `${o.kind}:${o.oldId}`)));
    aligned = choices.map((c) => ({ perms: new Map((c.perms ?? []).flatMap((perm) => { const v = target[LIST[c.kind]].get(c.id)!.perms.get(perm); return v ? [[perm, v] as const] : []; })) }));
    if (choices.length) changes.push(...await resetItems(client, sid, target, choices, { dryRun: opts.dryRun, onStopped }));
    if (stopped !== undefined) return { result: { ...result, stopped }, ids, snap, aligned };

    for (const ref of passwords) {
      const password = opts.channels?.find((c) => c.id === ref)?.password;
      if (!ready.has(ref) && password) await set({ kind: 'channel', id: ids.channel.get(ref)!, name: nameIn(snap, 'channel', ref), key: 'channel_flag_password' }, '1', 'channeledit', { cid: ids.channel.get(ref), channel_password: password });
    }
    const fallback = full ? template.channels.find((c) => c.default) : undefined;
    const fallbackId = fallback && ids.channel.get(fallback.ref);
    if (fallback && (opts.dryRun || fallbackId) && now.channels.get(fallbackId ?? 0)?.fields.channel_flag_default !== '1') {
      await set({ kind: 'channel', id: fallbackId ?? 0, name: fallback.fields.channel_name, key: 'channel_flag_default' }, '1', 'channeledit', { cid: fallbackId, channel_flag_default: 1 });
    }
    // The order: every one that is not right below its neighbour in the template goes there. Between others of the server
    // it is enough that they follow each other. One that was moved under another parent since stays there. In a check
    // the new ones, numbered -ref, are put where a run creates them.
    const at = (ref: number) => ids.channel.get(ref) ?? (opts.dryRun && ready.has(ref) ? -ref : undefined);
    const siblings = new Map<number, number[]>();
    const placed = new Set(ids.channel.values());
    for (const c of full ? snap.channels.values() : []) {
      const id = at(c.id);
      const pid = c.pid === 0 ? 0 : at(c.pid);
      if (id === undefined || pid === undefined) continue;
      if (!siblings.has(pid)) siblings.set(pid, snapshotOrder(now, [...now.channels.values()].filter((x) => x.pid === pid).map((x) => x.id)));
      const order = siblings.get(pid)!;
      if (id > 0 && !order.includes(id)) continue;
      let above = c.order;
      while (above !== 0 && !order.includes(at(above) ?? 0)) above = snap.channels.get(above)!.order;
      const below = above === 0 ? 0 : at(above)!;
      if (id < 0) {
        // The first one goes right above the next of the template that is there, as snapshot-restore-channels.ts does it.
        const following = snapshotOrder(snap, [...snap.channels.values()].filter((x) => x.pid === c.pid).map((x) => x.id)).map(at).find((x) => x !== undefined && order.includes(x));
        const next = below === 0 && !empty ? order.indexOf(following ?? 0) : order.indexOf(below) + 1;
        order.splice(next < 0 ? order.length : next, 0, id);
        placed.add(id);
        continue;
      }
      const ours = order.filter((x) => placed.has(x));
      const others = order.length - ours.length > (pid === 0 ? spare : 0);
      if (others && below === 0) continue;
      const among = others ? ours : order;
      if ((among[among.indexOf(id) - 1] ?? 0) === below) continue;
      await set({ kind: 'channel', id, name: nameIn(now, 'channel', id), key: 'below' }, nameIn(snap, 'channel', above), 'channeledit', { cid: id, channel_order: below });
      order.splice(order.indexOf(id), 1);
      order.splice(order.indexOf(below) + 1, 0, id);
    }

    if (opts.server && template.server) {
      const line = (key: string) => ({ kind: 'server' as const, id: 0, name: '', key });
      for (const [key, value] of Object.entries(template.server.settings)) if ((now.server[key] ?? '') !== value) await set(line(key), value, 'serveredit', { [key]: value });
      for (const [key, field, kind] of DEFAULT_GROUPS) {
        const ref = template.server[key];
        const id = ref && ids[kind].get(ref);
        if (ref && (opts.dryRun || id) && String(id) !== now.server[field]) await set(line(field), nameIn(snap, kind, ref), 'serveredit', { [field]: id });
      }
    }
  } catch (err) {
    // Something is on the server already: the admin and the change log need to know what.
    if (opts.dryRun || !(outcomes.some((o) => o.status === 'created') || changes.length)) throw err;
    result.stopped = messageOf(err);
  }
  return { result, ids, snap, aligned };
}

/** What a flow's setting can name on this server, by input type; two of the same name are none. */
export type NamedObjects = Partial<Record<string, Map<string, number | null>>>;
export const byName = (list: Array<{ id: number; name: string }>) => list.reduce((map, o) => map.set(o.name, map.has(o.name) ? null : o.id), new Map<string, number | null>());

/** One of the template's flows with the ids of this server, and what is left to fill in or look at. `named`: for the settings that only have names. */
export function flowForServer(file: FlowTemplateFile, ids: Ids, named: NamedObjects = {}) {
  const idOf: Partial<Record<string, Map<number, number>>> = Object.fromEntries(KINDS.map((kind) => [FLOW_TYPE[kind], ids[kind]]));
  const found = new Map(file.inputs.filter((i) => FLOW_TEMPLATE_OBJECT_TYPES.includes(i.type))
    .map((i) => [i.key, i.default ? i.default.split(',').map((ref) => idOf[i.type]?.get(Number(ref))) : (i.names ?? []).map((name) => named[i.type]?.get(name))]));
  const values = Object.fromEntries([...found].map(([key, list]) => [key, list.filter(Boolean).join(',')]));
  const { flowData, subflows, missing } = templateToFlowData(file, values);
  // A list that lost one of its groups or channels is incomplete, whether the setting is required or not.
  const lacking = file.inputs.filter((i) => missing.includes(i.key) || found.get(i.key)?.some((id) => !id));
  for (const graph of [flowData, ...subflows.map((s) => s.flow)]) for (const kind of KINDS) switchFlowIds(graph, FLOW_TYPE[kind], ids[kind]);
  const nodes = templateNodes({ flow: flowData, subflows });
  const labels = new Map(nodes.map((n) => [n.id, n.label || n.type]));
  const open: FlowTemplateTarget[] = [
    ...lacking.flatMap((i) => i.targets), ...file.secrets, ...flowTemplateWarnings(nodes, file.inputs.flatMap((i) => i.targets)),
  ].map(({ node, field }) => ({ node: labels.get(node) ?? node, field }));
  return { flowData, subflows, open };
}
