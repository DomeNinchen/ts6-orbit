// The migration assistant (#702): every group and channel of another server's snapshot onto a virtual
// server, with normal commands (snapshot-restore.ts), never a deploy: what is there stays as it is.
// Ids of the two servers have nothing to do with each other, so everything is matched by name.
import type { SnapshotMigrateCheck, SnapshotMigrateRequest, SnapshotObjectKind, SnapshotRestoreOutcome } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { ParsedSnapshot, SnapshotChannel } from './ts-snapshot.js';
import type { QueryClient } from './id-references.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { codeOf, messageOf, restoreGroups } from './snapshot-restore.js';
import { restoreChannels } from './snapshot-restore-channels.js';

const UNKNOWN_PERMISSION = 2562;
const TOO_MANY = 1541; // names in one permget
const NO_RIGHT = 2568; // of permget: b_client_permissionoverview_own

type Choices = Pick<SnapshotMigrateRequest, 'groups' | 'channels'>;

/** Previews (dryRun) or creates everything that is not on the target yet: groups first, channel permissions may need them. */
export async function migrate(
  client: QueryClient, prisma: PrismaClient, configId: number, sid: number, snap: ParsedSnapshot,
  { groups = [], channels = [] }: Choices, opts: { dryRun?: boolean; username?: string; from?: string; append?: boolean; onStopped?: (message: string) => void },
): Promise<SnapshotRestoreOutcome[]> {
  const allGroups = (['serverGroup', 'channelGroup'] as const).flatMap((kind) => [...(kind === 'serverGroup' ? snap.serverGroups : snap.channelGroups).keys()]
    .map((id) => ({ kind, id, ...groups.find((g) => g.kind === kind && g.id === id) })));
  const chosen = new Map(channels.map((c) => [c.id, c]));
  const allChannels = [...snap.channels.keys()].map((id) => ({ id, ...chosen.get(id) }));
  return restoreAll(client, prisma, configId, sid, snap, { groups: allGroups, channels: allChannels }, { ...opts, otherServer: opts.from ?? true });
}

/** The chosen groups, then the chosen channels. When TeamSpeak stops answering in between, the outcomes until then still come through. */
export async function restoreAll(
  client: QueryClient, prisma: PrismaClient, configId: number, sid: number, snap: ParsedSnapshot,
  { groups = [], channels = [] }: Choices, opts: Parameters<typeof restoreGroups>[6],
): Promise<SnapshotRestoreOutcome[]> {
  const into: SnapshotRestoreOutcome[] = [];
  let stopped: string | undefined;
  const onStopped = (message: string) => { stopped = message; };
  try {
    if (groups.length) await restoreGroups(client, prisma, configId, sid, snap, groups, { ...opts, into, onStopped });
    if (channels.length && stopped === undefined) await restoreChannels(client, prisma, configId, sid, snap, channels, { ...opts, into, onStopped });
  } catch (err) {
    // Something is on the server already: the admin and the change log need to know what, and what is not.
    if (opts.dryRun || !into.some((o) => o.status === 'created')) throw err;
    stopped = messageOf(err);
  }
  if (stopped !== undefined) {
    const done = new Set(into.map((o) => `${o.kind}:${o.oldId}`));
    const left = [...groups, ...channels.map((c) => ({ kind: 'channel' as const, id: c.id }))].filter((o) => !done.has(`${o.kind}:${o.id}`));
    for (const { kind, id } of left) {
      const name = kind === 'channel' ? snap.channels.get(id)?.fields.channel_name : (kind === 'serverGroup' ? snap.serverGroups : snap.channelGroups).get(id)?.name;
      into.push({ kind, oldId: id, name: name ?? '', permissions: 0, status: 'failed', message: stopped, references: [] });
    }
    opts.onStopped?.(stopped);
  }
  return into;
}

/** Channels that would be created, had a password, and for which neither a new one nor "without" was chosen. */
export function undecidedPasswords(outcomes: SnapshotRestoreOutcome[], channels: Choices['channels'] = []): SnapshotRestoreOutcome[] {
  const without = new Set(channels.filter((c) => c.noPassword === true).map((c) => c.id));
  return outcomes.filter((o) => o.status === 'ready' && o.password === 'none' && !without.has(o.oldId));
}

/** Which right a channel needs to be created as it was. */
const CHANNEL_RIGHTS: Record<string, (c: SnapshotChannel) => boolean> = {
  b_channel_create_permanent: ({ fields: f }) => f.channel_flag_semi_permanent !== '1',
  b_channel_create_semi_permanent: ({ fields: f }) => f.channel_flag_semi_permanent === '1' && f.channel_flag_permanent !== '1',
  b_channel_create_child: (c) => c.pid !== 0,
  b_channel_create_with_sortorder: () => true,
  b_channel_create_with_topic: ({ fields: f }) => !!f.channel_topic,
  b_channel_create_with_description: ({ fields: f }) => !!f.channel_description,
  b_channel_create_with_password: ({ fields: f }) => f.channel_flag_password === '1',
  b_channel_create_with_banner: ({ fields: f }) => !!f.channel_banner_gfx_url || (f.channel_banner_mode ?? '0') !== '0',
  b_channel_create_with_maxclients: ({ fields: f }) => f.channel_flag_maxclients_unlimited === '0',
  b_channel_create_with_maxfamilyclients: ({ fields: f }) => f.channel_flag_maxfamilyclients_unlimited === '0' && f.channel_flag_maxfamilyclients_inherited !== '1',
  b_channel_modify_make_codec_encrypted: ({ fields: f }) => f.channel_codec_is_unencrypted === '0',
  b_channel_create_modify_with_codec_opusvoice: ({ fields: f }) => f.channel_codec === '4',
  b_channel_create_modify_with_codec_opusmusic: ({ fields: f }) => f.channel_codec === '5',
};

/** Permissions whose value may not exceed the caller's own power (2570 / 2569), whatever else it may; every other value is free. */
const LIMITED_BY = {
  i_permission_modify_power: ['i_permission_modify_power', 'i_channel_modify_power', 'i_channel_needed_modify_power', 'i_channel_permission_modify_power',
    'i_channel_needed_permission_modify_power', 'i_client_needed_permission_modify_power'],
  i_group_modify_power: ['i_group_modify_power', 'i_group_needed_modify_power', 'i_group_member_add_power', 'i_group_member_remove_power', 'i_client_permission_modify_power'],
};

const GRANT = 'i_needed_modify_power_';
/** Giving a permission to anybody takes its grant; a grant's own is itself. */
const grantOf = (perm: string) => (perm.startsWith(GRANT) ? perm : GRANT + perm.slice(2));

type RightsClient = Pick<WebQueryClient, 'executeJsonBody'>;

/** The caller's own values. A permission this TeamSpeak version does not know fails the whole question, so it is halved until the rest is answered. */
async function ownRights(client: RightsClient, sid: number, perms: string[]): Promise<Map<string, number>> {
  try {
    const answer = await client.executeJsonBody(sid, 'permget', { permsid: perms });
    return new Map((Array.isArray(answer) ? answer : [answer]).map((p) => [p.permsid, Number(p.permvalue)]));
  } catch (err) {
    if (![UNKNOWN_PERMISSION, TOO_MANY].includes(codeOf(err)!)) throw err;
    if (perms.length === 1) return new Map();
    const half = perms.length >> 1;
    return new Map([...await ownRights(client, sid, perms.slice(0, half)), ...await ownRights(client, sid, perms.slice(half))]);
  }
}

/** What stands in the way, looked up before anything is created (measured on 6.0.0-beta15). `aligned`: what existing groups and channels get. */
export async function checkMigration(client: RightsClient, sid: number, snap: ParsedSnapshot, outcomes: SnapshotRestoreOutcome[], aligned: Array<Pick<SnapshotChannel, 'perms'>> = []): Promise<SnapshotMigrateCheck> {
  const coming = <T>(kind: SnapshotObjectKind, from: Map<number, T>) => outcomes.filter((o) => o.kind === kind && o.status === 'ready').map((o) => from.get(o.oldId)!);
  const serverGroups = coming('serverGroup', snap.serverGroups);
  const channelGroups = coming('channelGroup', snap.channelGroups);
  const channels = coming('channel', snap.channels);
  const created = [...serverGroups, ...channelGroups, ...channels];

  // The backup before the run and the comparison after it read a snapshot too.
  const need = new Map([['b_virtualserver_snapshot_create', 1]]);
  if (serverGroups.length) need.set('b_virtualserver_servergroup_create', 1).set('b_virtualserver_servergroup_permission_list', 1);
  if (channelGroups.length) need.set('b_virtualserver_channelgroup_create', 1).set('b_virtualserver_channelgroup_permission_list', 1);
  if (channels.length) need.set('b_virtualserver_channel_permission_list', 1);
  for (const [perm, applies] of Object.entries(CHANNEL_RIGHTS)) if (channels.some(applies)) need.set(perm, 1);
  need.set('i_channel_create_modify_with_codec_maxquality', Math.max(0, ...channels.map((c) => Number(c.fields.channel_codec_quality) || 0)));
  for (const [own, limited] of Object.entries(LIMITED_BY)) need.set(own, Math.max(0, ...[...created, ...aligned].flatMap((o) => limited.map((p) => o.perms.get(p)?.value ?? 0))));

  const given = new Map<string, number>();
  for (const o of [...created, ...aligned]) for (const [perm, v] of o.perms) given.set(perm, Math.max(v.value, given.get(perm) ?? 0));

  let rights: Map<string, number> | null = null; // null: not to be found out
  try {
    rights = await ownRights(client, sid, [...new Set([...need.keys(), 'b_permission_modify_power_ignore', ...[...given.keys()].map(grantOf)])]);
  } catch (err) { if (codeOf(err) !== NO_RIGHT) throw err; }
  const missingRights = [...need].map(([perm, value]) => ({ perm, need: value, has: rights?.get(perm) ?? value })).filter((r) => r.has < r.need && r.has !== -1);
  // A grant counts when it is set and not above the caller's own power, and only up to that power it can be handed on.
  const power = rights?.get('i_permission_modify_power') === -1 ? Infinity : rights?.get('i_permission_modify_power') ?? 0;
  const cannotGive = !rights || rights.get('b_permission_modify_power_ignore') === 1 ? [] : [...given].filter(([perm, value]) => {
    const grant = rights!.get(grantOf(perm));
    return grant !== undefined && (grant === 0 || grant > power || (perm.startsWith(GRANT) && value > power));
  }).map(([perm]) => perm).sort((a, b) => a.localeCompare(b));

  const sum = (sizes: number[]) => sizes.reduce((n, x) => n + x, 0);
  return {
    ...(rights ? {} : { rightsUnknown: true as const }),
    missingRights,
    cannotGive,
    leftOut: {
      members: sum([...snap.serverGroupMembers.values()].map((m) => m.length)),
      channelMembers: sum([...snap.channelGroupMembers.values()].map((m) => m.size)),
      clientPermissions: snap.clientPerms.size + sum([...snap.channelClientPerms.values()].map((m) => m.size)),
      icons: new Set(created.map((o) => o.perms.get('i_icon_id')?.value).filter(Boolean)).size,
    },
  };
}
