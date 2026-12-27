// The migration assistant (#702): every group and channel of another server's snapshot onto a virtual
// server, with normal commands (snapshot-restore.ts), never a deploy: what is there stays as it is.
// Ids of the two servers have nothing to do with each other, so everything is matched by name.
import type { SnapshotMigrateCheck, SnapshotMigrateRequest, SnapshotRestoreOutcome } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { ParsedSnapshot, SnapshotChannel } from './ts-snapshot.js';
import type { QueryClient } from './id-references.js';
import { codeOf, restoreGroups } from './snapshot-restore.js';
import { restoreChannels } from './snapshot-restore-channels.js';

const OUT_OF_KEY_SCOPE = 5120;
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

/** What stands in the way, looked up before anything is created (measured on 6.0.0-beta15). */
export async function checkMigration(client: QueryClient, sid: number, snap: ParsedSnapshot, outcomes: SnapshotRestoreOutcome[]): Promise<SnapshotMigrateCheck> {
  const coming = outcomes.filter((o) => o.status === 'ready');
  const objects = (kind: SnapshotRestoreOutcome['kind']) => {
    const from: Map<number, { perms: ParsedSnapshot['clientPerms'] extends Map<number, infer P> ? P : never }> = kind === 'serverGroup' ? snap.serverGroups : kind === 'channelGroup' ? snap.channelGroups : snap.channels;
    return coming.filter((o) => o.kind === kind).map((o) => from.get(o.oldId)!);
  };
  const channels = objects('channel') as SnapshotChannel[];
  const created = [...objects('serverGroup'), ...objects('channelGroup'), ...channels];

  // The backup before the run and the comparison after it read a snapshot too.
  const need = new Map([['b_virtualserver_snapshot_create', 1]]);
  if (objects('serverGroup').length) need.set('b_virtualserver_servergroup_create', 1).set('b_virtualserver_servergroup_permission_list', 1);
  if (objects('channelGroup').length) need.set('b_virtualserver_channelgroup_create', 1).set('b_virtualserver_channelgroup_permission_list', 1);
  if (channels.length) need.set('b_virtualserver_channel_permission_list', 1);
  for (const [perm, applies] of Object.entries(CHANNEL_RIGHTS)) if (channels.some(applies)) need.set(perm, 1);
  need.set('i_channel_create_modify_with_codec_maxquality', Math.max(0, ...channels.map((c) => Number(c.fields.channel_codec_quality) || 0)));

  const own = async (permsid: string): Promise<number | null> => {
    try {
      const r = await client.execute(sid, 'permget', { permsid });
      return Number((Array.isArray(r) ? r[0] : r)?.permvalue ?? 0);
    } catch (err) {
      if (codeOf(err) === UNKNOWN_PERMISSION) return null; // this TeamSpeak version has no such right, so it asks for none
      throw err;
    }
  };
  // Nobody can set a permission to more than the own modify power (2570), unless allowed to ignore that.
  if (!await own('b_permission_modify_power_ignore')) need.set('i_permission_modify_power', Math.max(0, ...created.flatMap((o) => [...o.perms.values()].map((p) => p.value))));
  const missingRights: SnapshotMigrateCheck['missingRights'] = [];
  for (const [perm, value] of need) {
    const has = await own(perm);
    if (has !== null && has < value && has !== -1) missingRights.push({ perm, need: value, has });
  }

  // The rights are there and the key still may not use them: only a command of that scope tells.
  let keyScope = false;
  if (!missingRights.some((r) => r.perm === 'b_virtualserver_snapshot_create')) {
    try { await client.execute(sid, 'serversnapshotcreate'); } catch (err) {
      if (codeOf(err) !== OUT_OF_KEY_SCOPE) throw err;
      keyScope = true;
    }
  }

  const count = (m: Map<number, { size: number } | number[]>) => [...m.values()].reduce((n, x) => n + (Array.isArray(x) ? x.length : x.size), 0);
  const icons = new Set(created.map((o) => o.perms.get('i_icon_id')?.value).filter(Boolean));
  return {
    ...(keyScope ? { keyScope: true as const } : {}),
    missingRights,
    leftOut: { members: count(snap.serverGroupMembers), channelMembers: count(snap.channelGroupMembers), clientPermissions: snap.clientPerms.size + count(snap.channelClientPerms), icons: icons.size },
  };
}
