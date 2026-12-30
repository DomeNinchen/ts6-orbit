// Every place where the manager's settings and bot flows name a server group, channel group or channel
// of one virtual server, and putting another id there (#702: a restored object has a new one). All
// records are read once, so many objects can be looked up and switched without asking the database
// again; a flow with several switched places still gets one new version.
import { flowIdPlaces, idsAt, RANK_DEFAULTS, rankSettingsProblem, swapIdAt, switchFlowId, TEMP_GROUP_OPEN_STATES } from '@ts6/common';
import type { IdPlaceType, SnapshotGroupReference, SnapshotObjectKind, SnapshotSwitchBlock } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { BotEngine } from '../bot-engine/engine.js';
import type { VoiceBotManager } from '../voice/voice-bot-manager.js';
import type { RaidProtectionService } from './raid-protection.js';
import type { RankSystemService } from './rank-system.js';
import { flowLogicKey } from './flow-approval.js';
import { flowVersionsKept, recordFlowVersion } from './flow-versions.js';
import { onlineCountKey } from './online-count.js';
import { closeOpenCases, resetQueueState } from './support-queue.js';

export interface QueryClient {
  execute(sid: number, command: string, params?: Record<string, unknown>): Promise<any>;
  /** Also a list of rows for one command. */
  executeJsonBody(sid: number, command: string, body: Record<string, any>): Promise<any>;
}

export interface LiveServer {
  /** virtualserver_unique_identifier: a snapshot deploy sets the one in the snapshot, so with an own snapshot it stays, unlike the ids. */
  uid: string;
  port: number;
  defaultServerGroup: number;
  /** The connection has no other virtual server, so its connection-wide settings can only mean this one. */
  onlyServer: boolean;
}

const list = (v: unknown): any[] => (Array.isArray(v) ? v : v ? [v] : []);

export async function readLiveServer(client: QueryClient, sid: number): Promise<LiveServer> {
  const info = list(await client.execute(sid, 'serverinfo'))[0] ?? {};
  let servers = 0;
  try { servers = list(await client.execute(0, 'serverlist')).length; } catch { /* no right to list them: not known to be the only one */ }
  return {
    uid: String(info.virtualserver_unique_identifier ?? ''),
    port: Number(info.virtualserver_port),
    defaultServerGroup: Number(info.virtualserver_default_server_group),
    onlyServer: servers === 1,
  };
}

/** What a switched setting needs besides the database: the running service has to take it over. */
export interface SwitchServices {
  botEngine?: Pick<BotEngine, 'reloadFlow'>;
  raid?: Pick<RaidProtectionService, 'reload'>;
  ranks?: Pick<RankSystemService, 'reload'>;
  voiceBots?: Pick<VoiceBotManager, 'getBot'>;
  widgetCache?: { delete(token: string): unknown; clear(): void };
  username?: string;
}

interface Place extends SnapshotGroupReference {
  /** Puts the new id in; false, and nothing changed, when it is there already. */
  swap(value: any, to: number): boolean;
  /** Any other reason this id cannot go there. */
  refuses?(to: number): SnapshotSwitchBlock | undefined;
}

/** One stored record with the places in it. `save` writes `value` back and tells the running service. */
interface Holder {
  value: any;
  find(kind: SnapshotObjectKind, id: number): Place[];
  save(services: SwitchServices): Promise<void>;
}

/** Where in the record ids of a kind sit; the last part names the id in a list of rows. */
type Field = [kind: SnapshotObjectKind, path: string, rowKey?: string];

function record(
  { where, id, detail = '', value, fields, blocked, valid, refuses }: {
    where: SnapshotGroupReference['where']; id: string | number; detail?: string; value: any; fields: Field[];
    blocked?: SnapshotSwitchBlock;
    /** Rules across fields, checked before the change counts. */
    valid?: (value: any) => boolean;
    refuses?: (field: string, to: number) => SnapshotSwitchBlock | undefined;
  },
  save: Holder['save'],
): Holder {
  return {
    value,
    save,
    find: (kind, old) => fields.filter(([k, path, rowKey]) => k === kind && idsAt(value, path, rowKey).includes(old)).map(([, path, rowKey]) => ({
      where, detail, field: path, key: `${where}:${id}:${path}`, ...(blocked ? { blocked } : {}),
      refuses: (to) => refuses?.(path, to),
      swap: (v, to) => {
        if (valid) {
          const tried = structuredClone(v);
          if (swapIdAt(tried, path, old, to, rowKey) && !valid(tried)) return false;
        }
        return swapIdAt(v, path, old, to, rowKey);
      },
    })),
  };
}

const parse = (text: string | null | undefined): any => { try { return JSON.parse(text ?? 'null'); } catch { return null; } };

/** Every write names what was read: a record somebody saved in the meantime is not overwritten. */
function saved({ count }: { count: number }): void {
  if (count === 0) throw new Error('It was changed at the same time by someone else; load the page again');
}

export type References = Holder[];

/** All records of this virtual server that can name an id. */
export async function loadReferences(prisma: PrismaClient, configId: number, sid: number, server: LiveServer): Promise<References> {
  const vs = { serverConfigId: configId, sid };
  const countKeys = { dashboard: onlineCountKey(configId, sid, 'dashboard'), widgets: onlineCountKey(configId, sid, 'widgets') };
  const [protectedRows, temporary, queues, raid, ranks, portal, ownChannels, moderation, counts, tiles, commands, admins, bots, widgets, flows] = await Promise.all([
    prisma.protectedServerGroup.findMany({ where: vs }),
    prisma.temporaryServerGroup.findMany({ where: { ...vs, state: { in: [...TEMP_GROUP_OPEN_STATES] } }, select: { id: true, sgid: true, cldbid: true } }),
    prisma.supportQueue.findMany({ where: vs }),
    prisma.raidProtection.findUnique({ where: { serverConfigId_sid: vs } }),
    prisma.rankSystem.findUnique({ where: { serverConfigId_sid: vs } }),
    prisma.portalSettings.findUnique({ where: { serverConfigId_sid: vs } }),
    prisma.portalChannel.findMany({ where: vs, select: { id: true, cid: true, nickname: true } }),
    prisma.moderationSettings.findUnique({ where: { serverConfigId_sid: vs } }),
    prisma.appSetting.findMany({ where: { key: { in: Object.values(countKeys) } } }),
    prisma.userSetting.findMany({ where: { key: 'onlineGroups' }, include: { user: { select: { username: true } } } }),
    prisma.botCommandPermission.findMany({ where: { serverConfigId: configId } }),
    prisma.botCommandAdminGroup.findMany({ where: { serverConfigId: configId } }),
    prisma.musicBot.findMany({ where: { serverConfigId: configId, voicePort: server.port, defaultChannel: { not: null } }, select: { id: true, name: true, defaultChannel: true } }),
    prisma.widget.findMany({ where: { serverConfigId: configId, virtualServerId: sid }, select: { id: true, name: true, token: true, visibleChannels: true, bannerChannels: true } }),
    prisma.botFlow.findMany({ where: { serverConfigId: configId, virtualServerId: sid }, select: { id: true, name: true, version: true, flowData: true } }),
  ]);
  const connectionWide: SnapshotSwitchBlock | undefined = server.onlyServer ? undefined : 'several-servers';
  const out: Holder[] = [];

  const protectedGroups = { rows: protectedRows.map((r) => ({ id: r.id, sgid: r.sgid })) };
  out.push(record({ where: 'protected-group', id: 'all', value: protectedGroups, fields: [['serverGroup', 'rows', 'sgid']] }, async () => {
    for (const r of protectedGroups.rows) {
      const old = protectedRows.find((x) => x.id === r.id)!.sgid;
      if (r.sgid !== old) saved(await prisma.protectedServerGroup.updateMany({ where: { id: r.id, sgid: old }, data: { sgid: r.sgid } }));
    }
  }));

  const memberships = { rows: temporary.map((r) => ({ ...r })) };
  out.push({
    value: memberships,
    find: (kind, old) => {
      const count = kind === 'serverGroup' ? memberships.rows.filter((r) => r.sgid === old).length : 0;
      if (!count) return [];
      return [{
        where: 'temporary-group', detail: String(count), key: 'temporary-group:all:sgid',
        swap: (v: typeof memberships, to) => {
          const mine = v.rows.filter((r) => r.sgid === old);
          // Somebody with a deadline in the new group already keeps that one.
          if (mine.some((m) => v.rows.some((r) => r.sgid === to && r.cldbid === m.cldbid))) return false;
          for (const r of mine) r.sgid = to;
          return true;
        },
      }];
    },
    save: async () => {
      for (const r of memberships.rows) {
        const old = temporary.find((x) => x.id === r.id)!.sgid;
        if (r.sgid !== old) await prisma.temporaryServerGroup.updateMany({ where: { id: r.id, sgid: old }, data: { sgid: r.sgid } });
      }
    },
  });

  for (const q of queues) {
    const value = { ...parse(q.settings), channelId: q.channelId };
    out.push(record({
      where: 'support-queue', id: q.id, detail: String(value.name ?? ''), value,
      fields: [['channel', 'channelId'], ['channel', 'afkChannelIds'], ['serverGroup', 'vipGroupIds'], ['serverGroup', 'supporterGroupIds']],
      refuses: (field, to) => (field === 'channelId' && queues.some((x) => x.id !== q.id && x.channelId === to) ? 'taken' : undefined),
    }, async () => {
      const { channelId, ...settings } = value;
      saved(await prisma.supportQueue.updateMany({ where: { id: q.id, channelId: q.channelId, settings: q.settings }, data: { channelId, settings: JSON.stringify(settings) } }));
      if (channelId === q.channelId) return;
      // As when an admin picks another waiting channel: what was open belongs to the old one.
      await closeOpenCases(prisma, q.id);
      resetQueueState(q.id);
    }));
  }

  const raidSettings = parse(raid?.settings);
  if (raid && raidSettings) {
    out.push(record({
      where: 'raid-protection', id: raid.id, value: raidSettings,
      fields: [['serverGroup', 'exemptGroupIds'], ['serverGroup', 'notifyGroupIds'], ['serverGroup', 'restrictGroupId']],
    }, async ({ raid: service }) => {
      saved(await prisma.raidProtection.updateMany({ where: { id: raid.id, settings: raid.settings }, data: { settings: JSON.stringify(raidSettings) } }));
      await service?.reload(configId, sid);
    }));
  }

  const rankSettings = parse(ranks?.settings);
  if (ranks && rankSettings) {
    out.push(record({
      where: 'rank-system', id: ranks.id, value: rankSettings,
      fields: [['serverGroup', 'excludeGroupIds'], ['serverGroup', 'tiers', 'groupId'], ['serverGroup', 'multipliers', 'groupId'], ['channel', 'channelMultipliers', 'channelId']],
      valid: (v) => rankSettingsProblem({ ...RANK_DEFAULTS, ...v }) === null,
      // The page refuses these as tier groups too (utils/portal-groups.ts, groupBlocked). As stored: a protection
      // switched in the same go was on the old group as well, next to its tier.
      refuses: (field, to) => (field === 'tiers' && (to === server.defaultServerGroup || protectedRows.some((r) => r.sgid === to)) ? 'not-allowed' : undefined),
    }, async ({ ranks: service }) => {
      saved(await prisma.rankSystem.updateMany({ where: { id: ranks.id, settings: ranks.settings }, data: { settings: JSON.stringify(rankSettings) } }));
      await service?.reload(configId, sid);
    }));
  }

  const portalSettings = parse(portal?.settings);
  if (portal && portalSettings) {
    out.push(record({
      where: 'portal', id: portal.id, value: portalSettings,
      fields: [
        ['serverGroup', 'allowedGroups'],
        ...Object.keys(portalSettings.features ?? {}).map((f): Field => ['serverGroup', `features.${f}.groups`]),
        ['serverGroup', 'features.groups.selectable'],
        ['channel', 'features.channel.parentChannelId'], ['channelGroup', 'features.channel.channelGroupId'],
      ],
    }, async () => {
      saved(await prisma.portalSettings.updateMany({ where: { id: portal.id, settings: portal.settings }, data: { settings: JSON.stringify(portalSettings) } }));
    }));
  }

  for (const own of ownChannels) {
    const value = { cid: own.cid };
    out.push(record({
      where: 'portal-channel', id: own.id, detail: own.nickname, value, fields: [['channel', 'cid']],
      refuses: (_field, to) => (ownChannels.some((c) => c.id !== own.id && c.cid === to) ? 'taken' : undefined),
      // Another channel, so another unique identifier: read again when the owner opens the page.
    }, async () => { saved(await prisma.portalChannel.updateMany({ where: { id: own.id, cid: own.cid }, data: { cid: value.cid, channelUid: '' } })); }));
  }

  const moderationSettings = parse(moderation?.settings);
  if (moderation && moderationSettings) {
    out.push(record({ where: 'moderation', id: moderation.id, value: moderationSettings, fields: [['serverGroup', 'punishmentGroupIds'], ['serverGroup', 'rules', 'sgid']] }, async () => {
      saved(await prisma.moderationSettings.updateMany({ where: { id: moderation.id, settings: moderation.settings }, data: { settings: JSON.stringify(moderationSettings) } }));
    }));
  }

  for (const [scope, key] of Object.entries(countKeys)) {
    const row = counts.find((c) => c.key === key);
    const value = { [scope]: parse(row?.value) };
    if (!row || !value[scope]) continue;
    out.push(record({ where: 'online-count', id: scope, value, fields: [['serverGroup', `${scope}.excludedGroups`]] }, async ({ widgetCache }) => {
      saved(await prisma.appSetting.updateMany({ where: { key, value: row.value }, data: { value: JSON.stringify(value[scope]) } }));
      // As when the filter is saved on the page: the widgets keep a counted number for a while.
      if (scope === 'widgets') widgetCache?.clear();
    }));
  }

  for (const row of tiles) {
    const value = parse(row.value);
    if (!value) continue;
    out.push(record({ where: 'dashboard-tile', id: row.id, detail: row.user.username, value, fields: [['serverGroup', `${configId}:${sid}`, 'sgid']] }, async () => {
      saved(await prisma.userSetting.updateMany({ where: { id: row.id, value: row.value }, data: { value: JSON.stringify(value) } }));
    }));
  }

  for (const row of commands) {
    const value = { allowedGroupIds: row.allowedGroupIds };
    out.push(record({ where: 'command-permission', id: row.id, detail: row.command, value, fields: [['serverGroup', 'allowedGroupIds']], blocked: connectionWide }, async () => {
      saved(await prisma.botCommandPermission.updateMany({ where: { id: row.id, allowedGroupIds: row.allowedGroupIds }, data: value }));
    }));
  }
  const adminGroups = { rows: admins.map((r) => ({ id: r.id, groupId: r.groupId })) };
  out.push(record({ where: 'command-admin-group', id: 'all', value: adminGroups, fields: [['serverGroup', 'rows', 'groupId']], blocked: connectionWide }, async () => {
    for (const r of adminGroups.rows) {
      const old = admins.find((x) => x.id === r.id)!.groupId;
      if (r.groupId !== old) saved(await prisma.botCommandAdminGroup.updateMany({ where: { id: r.id, groupId: old }, data: { groupId: r.groupId } }));
    }
  }));

  // A music bot's default channel may also be a name; only an exact id counts.
  for (const bot of bots.filter((b) => /^\d+$/.test(b.defaultChannel!))) {
    const value = { defaultChannel: bot.defaultChannel! };
    out.push(record({ where: 'music-bot', id: bot.id, detail: bot.name, value, fields: [['channel', 'defaultChannel']] }, async ({ voiceBots }) => {
      saved(await prisma.musicBot.updateMany({ where: { id: bot.id, defaultChannel: bot.defaultChannel }, data: value }));
      voiceBots?.getBot(bot.id)?.updateConfig(value);
    }));
  }

  for (const w of widgets) {
    const value = { visibleChannels: parse(w.visibleChannels), bannerChannels: parse(w.bannerChannels) };
    out.push(record({ where: 'widget', id: w.id, detail: w.name, value, fields: [['channel', 'visibleChannels'], ['channel', 'bannerChannels']] }, async ({ widgetCache }) => {
      saved(await prisma.widget.updateMany({
        where: { id: w.id, visibleChannels: w.visibleChannels, bannerChannels: w.bannerChannels },
        data: { visibleChannels: JSON.stringify(value.visibleChannels ?? []), bannerChannels: JSON.stringify(value.bannerChannels ?? []) },
      }));
      widgetCache?.delete(w.token);
    }));
  }

  for (const flow of flows) {
    const value = parse(flow.flowData);
    if (!value) continue;
    out.push({
      value,
      find: (kind, old) => flowIdPlaces(value, kind.toLowerCase() as IdPlaceType, old).map((p) => ({
        where: 'flow', detail: `${flow.name} / ${p.node}`, field: p.field, key: `flow:${flow.id}:${p.nodeId}:${p.field}`,
        ...(p.byHand ? { blocked: 'by-hand' as const } : {}),
        swap: (v, to) => switchFlowId(v, p, kind.toLowerCase() as IdPlaceType, old, to),
      })),
      save: async ({ botEngine, username }) => {
        const flowData = JSON.stringify(value);
        const logicChanged = flowLogicKey(value) !== flowLogicKey(parse(flow.flowData));
        saved(await prisma.botFlow.updateMany({ where: { id: flow.id, flowData: flow.flowData }, data: { flowData, ...(logicChanged ? { version: flow.version + 1 } : {}) } }));
        await recordFlowVersion(prisma, await flowVersionsKept(prisma), flow.id, flowData, { createdBy: username ?? null, source: 'save' });
        await botEngine?.reloadFlow(flow.id);
      },
    });
  }
  return out;
}

const blockOf = (value: any, place: Place, to: number): SnapshotSwitchBlock | undefined =>
  place.blocked ?? place.refuses?.(to) ?? (place.swap(structuredClone(value), to) ? undefined : 'taken');

const shown = ({ swap: _swap, refuses: _refuses, blocked: _blocked, ...ref }: Place): SnapshotGroupReference => ref;

/** The places naming one of these ids (see RestoredIds.former); with the id it has now also whether each one can be switched. */
export function referencesTo(refs: References, kind: SnapshotObjectKind, oldIds: number[], newId?: number): SnapshotGroupReference[] {
  const found = refs.flatMap((h) => oldIds.flatMap((id) => h.find(kind, id)).map((p) => {
    const blocked = newId === undefined ? p.blocked : blockOf(h.value, p, newId);
    return { ...shown(p), ...(blocked ? { blocked } : {}) };
  }));
  return [...new Map(found.map((r) => [r.key, r])).values()];
}

/** `ids`: every id to look for, when the object had others in between. */
export interface SwitchItem { kind: SnapshotObjectKind; oldId: number; newId: number; places: string[]; ids?: number[] }
export interface SwitchedPlace { item: SwitchItem; place: SnapshotGroupReference; status: 'switched' | 'skipped' | 'failed'; reason?: SnapshotSwitchBlock | 'gone'; message?: string }

/** Switches the named places, each on its own: what cannot be is left as it is and said so. */
export async function switchReferences(refs: References, items: SwitchItem[], services: SwitchServices): Promise<SwitchedPlace[]> {
  const out: SwitchedPlace[] = [];
  const changed = new Map<Holder, SwitchedPlace[]>();
  for (const item of items) {
    const places = refs.flatMap((holder) => (item.ids ?? [item.oldId]).flatMap((id) => holder.find(item.kind, id)).map((place) => ({ holder, place })));
    for (const key of new Set(item.places)) {
      const hit = places.find((p) => p.place.key === key);
      if (!hit) { out.push({ item, place: goneReference(key), status: 'skipped', reason: 'gone' }); continue; }
      const { holder, place } = hit;
      const reason = place.blocked ?? place.refuses?.(item.newId) ?? (place.swap(holder.value, item.newId) ? undefined : 'taken');
      const result: SwitchedPlace = { item, place: shown(place), status: reason ? 'skipped' : 'switched', ...(reason ? { reason } : {}) };
      out.push(result);
      if (!reason) changed.set(holder, [...(changed.get(holder) ?? []), result]);
    }
  }
  for (const [holder, results] of changed) {
    try { await holder.save(services); } catch (err) {
      for (const r of results) { r.status = 'failed'; r.message = (err as Error).message; }
    }
  }
  return out;
}

/** What a key still says about a place that is no longer there. */
export const goneReference = (key: string): SnapshotGroupReference => ({ where: key.split(':')[0] as SnapshotGroupReference['where'], detail: '', key });
