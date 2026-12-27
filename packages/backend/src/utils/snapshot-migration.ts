// The migration assistant (#702): every group and channel of another server's snapshot onto a virtual
// server, with normal commands (snapshot-restore.ts), never a deploy: what is there stays as it is.
// Ids of the two servers have nothing to do with each other, so everything is matched by name.
import type { SnapshotMigrateCheck, SnapshotMigrateRequest, SnapshotObjectKind, SnapshotRestoreOutcome } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { ParsedSnapshot, SnapshotChannel } from './ts-snapshot.js';
import type { QueryClient } from './id-references.js';
import { codeOf, restoreGroups } from './snapshot-restore.js';
import { restoreChannels } from './snapshot-restore-channels.js';

const UNKNOWN_PERMISSION = 2562;

type Choices = Pick<SnapshotMigrateRequest, 'groups' | 'channels'>;

/** Previews (dryRun) or creates everything that is not on the target yet: groups first, channel permissions may need them. */
export async function migrate(
  client: QueryClient, prisma: PrismaClient, configId: number, sid: number, snap: ParsedSnapshot,
  { groups = [], channels = [] }: Choices, opts: { dryRun?: boolean; username?: string },
): Promise<SnapshotRestoreOutcome[]> {
  const all = (['serverGroup', 'channelGroup'] as const).flatMap((kind) => [...(kind === 'serverGroup' ? snap.serverGroups : snap.channelGroups).keys()]
    .map((id) => ({ kind, id, ...groups.find((g) => g.kind === kind && g.id === id) })));
  const chosen = new Map(channels.map((c) => [c.id, c]));
  const foreign = { ...opts, otherServer: true };
  return [
    ...await restoreGroups(client, prisma, configId, sid, snap, all, foreign),
    ...await restoreChannels(client, prisma, configId, sid, snap, [...snap.channels.keys()].map((id) => ({ id, ...chosen.get(id) })), foreign),
  ];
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
  b_channel_create_with_banner: ({ fields: f }) => !!f.channel_banner_gfx_url,
  b_channel_create_with_maxclients: ({ fields: f }) => f.channel_flag_maxclients_unlimited === '0',
  b_channel_create_with_maxfamilyclients: ({ fields: f }) => f.channel_flag_maxfamilyclients_unlimited === '0' && f.channel_flag_maxfamilyclients_inherited !== '1',
  b_channel_create_modify_with_codec_opusvoice: ({ fields: f }) => f.channel_codec === '4',
  b_channel_create_modify_with_codec_opusmusic: ({ fields: f }) => f.channel_codec === '5',
};

/** Permissions whose value may not exceed the caller's own power (2570 / 2569), whatever else it may; every other value is free. */
const LIMITED_BY = {
  i_permission_modify_power: ['i_permission_modify_power', 'i_channel_modify_power', 'i_channel_needed_modify_power', 'i_channel_permission_modify_power',
    'i_channel_needed_permission_modify_power', 'i_client_needed_permission_modify_power'],
  i_group_modify_power: ['i_group_modify_power', 'i_group_needed_modify_power', 'i_group_member_add_power', 'i_group_member_remove_power', 'i_client_permission_modify_power'],
};

/** What stands in the way, looked up before anything is created (measured on 6.0.0-beta15). */
export async function checkMigration(client: QueryClient, sid: number, snap: ParsedSnapshot, outcomes: SnapshotRestoreOutcome[]): Promise<SnapshotMigrateCheck> {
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
  for (const [own, limited] of Object.entries(LIMITED_BY)) need.set(own, Math.max(0, ...created.flatMap((o) => limited.map((p) => o.perms.get(p)?.value ?? 0))));

  const missingRights: SnapshotMigrateCheck['missingRights'] = [];
  for (const [perm, value] of need) {
    if (value === 0) continue;
    try {
      const answer = await client.execute(sid, 'permget', { permsid: perm });
      const has = Number((Array.isArray(answer) ? answer[0] : answer)?.permvalue ?? 0);
      if (has < value && has !== -1) missingRights.push({ perm, need: value, has });
    } catch (err) {
      if (codeOf(err) !== UNKNOWN_PERMISSION) throw err; // this TeamSpeak version has no such right, so it asks for none
    }
  }

  const sum = (sizes: number[]) => sizes.reduce((n, x) => n + x, 0);
  return {
    missingRights,
    leftOut: {
      members: sum([...snap.serverGroupMembers.values()].map((m) => m.length)),
      channelMembers: sum([...snap.channelGroupMembers.values()].map((m) => m.size)),
      clientPermissions: snap.clientPerms.size + sum([...snap.channelClientPerms.values()].map((m) => m.size)),
      icons: new Set(created.map((o) => o.perms.get('i_icon_id')?.value).filter(Boolean)).size,
    },
  };
}
