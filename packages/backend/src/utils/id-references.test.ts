// Finding and switching old ids on a real database with every kind of place filled in, next to a second
// virtual server that uses the same numbers and must come out untouched.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '../generated/prisma/client.js';
import { RAID_DEFAULTS, RANK_DEFAULTS, SUPPORT_QUEUE_DEFAULTS, portalDefaults } from '@ts6/common';
import { freshDatabase } from '../routes/bot-routes.test-helpers.js';
import { loadReferences, referencesTo } from './id-references.js';
import { listRestoredIds, RestoredIds, switchRestoredIds } from './restored-ids.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-refs-'));
let prisma: PrismaClient;

/** Server groups 9 and 20 (old 10), channel 50 (old 3), channel group 30 (old 5) are on virtual server 1. */
const ts = {
  servers: 1,
  groups: [1, 9, 20],
  executeJsonBody: async () => [],
  async execute(sid: number, command: string) {
    switch (command) {
      case 'serverinfo': return [{ virtualserver_unique_identifier: 'uid-1', virtualserver_port: '9987', virtualserver_default_server_group: '9' }];
      case 'serverlist': return Array.from({ length: ts.servers }, (_, i) => ({ virtualserver_id: String(i + 1) }));
      case 'servergrouplist': return ts.groups.map((id) => ({ sgid: String(id), type: id === 1 ? '2' : '1', name: `g${id}` }));
      case 'channelgrouplist': return [{ cgid: '30', type: '1', name: 'c30' }];
      case 'channellist': return [{ cid: '1' }, { cid: '50' }];
    }
    throw new Error(`unexpected ${command} on ${sid}`);
  },
};

const flow = () => ({
  nodes: [
    { id: 'n1', type: 'action_groupAdd', label: 'Give VIP', config: { groupId: '10' } },
    { id: 'n2', type: 'action_move', label: 'Move', config: { channelId: '3' } },
    { id: 'n3', type: 'condition', label: 'VIP?', config: { expression: "hasGroup(event.client_servergroups,'10') and temp.n > 10" } },
  ],
  edges: [],
});

/** The same settings with the same numbers for one virtual server. */
async function fill(sid: number) {
  const vs = { serverConfigId: 1, sid };
  await prisma.protectedServerGroup.create({ data: { ...vs, sgid: 10 } });
  for (const cldbid of [70, 71]) await prisma.temporaryServerGroup.create({ data: { ...vs, sgid: 10, cldbid, clientUid: `u${cldbid}`, clientNickname: `c${cldbid}`, expiresAt: new Date(), grantedBy: 'x' } });
  await prisma.temporaryServerGroup.create({ data: { ...vs, sgid: 10, cldbid: 72, clientUid: 'u', clientNickname: 'ended', expiresAt: new Date(), grantedBy: 'x', state: 'revoked' } });
  await prisma.supportQueue.create({ data: { ...vs, channelId: 3, settings: JSON.stringify({ ...SUPPORT_QUEUE_DEFAULTS, name: 'Help', vipGroupIds: [10], supporterGroupIds: [9, 10], afkChannelIds: [3] }) } });
  await prisma.raidProtection.create({ data: { ...vs, settings: JSON.stringify({ ...RAID_DEFAULTS, exemptGroupIds: [10], notifyGroupIds: [10, 20], restrictGroupId: 10 }) } });
  await prisma.rankSystem.create({ data: { ...vs, settings: JSON.stringify({ ...RANK_DEFAULTS, excludeGroupIds: [9], tiers: [{ hours: 5, groupId: 10 }], channelMultipliers: [{ channelId: 3, factor: 0 }] }) } });
  await prisma.portalSettings.create({ data: { ...vs, settings: JSON.stringify({ ...portalDefaults(), allowedGroups: [10], features: { groups: { enabled: true, groups: [10], selectable: [9, 10], maxSelected: 1 }, channel: { enabled: true, groups: [], parentChannelId: 3, channelGroupId: 5, deleteEmptyDays: 0 } } }) } });
  await prisma.portalChannel.create({ data: { ...vs, uid: 'U=', cldbid: 70, nickname: 'Anna', cid: 3, channelUid: 'old' } });
  await prisma.moderationSettings.create({ data: { ...vs, settings: JSON.stringify({ punishmentGroupIds: [9, 10], rules: [{ action: 'group', sgid: 10 }, { action: 'ban', sgid: null }] }) } });
  for (const scope of ['dashboard', 'widgets']) await prisma.appSetting.create({ data: { key: `online_count_filter:1:${sid}:${scope}`, value: JSON.stringify({ excludedGroups: [10], excludeMusicBots: true }) } });
  await prisma.musicBot.create({ data: { name: `Radio ${sid}`, serverConfigId: 1, defaultChannel: '3', voicePort: 9986 + sid } as any });
  await prisma.widget.create({ data: { name: `W${sid}`, token: `t${sid}`, serverConfigId: 1, virtualServerId: sid, visibleChannels: '[1,3]', bannerChannels: '[3]' } as any });
  await prisma.botFlow.create({ data: { name: 'Welcome', serverConfigId: 1, virtualServerId: sid, flowData: JSON.stringify(flow()), enabled: true } });
}

/** Everything the switching could change, for one virtual server. */
async function state(sid: number) {
  const vs = { serverConfigId: 1, sid };
  const json = (s?: string | null) => JSON.parse(s ?? 'null');
  const f = (await prisma.botFlow.findFirst({ where: { virtualServerId: sid } }))!;
  return {
    protected: (await prisma.protectedServerGroup.findMany({ where: vs })).map((r) => r.sgid),
    temporary: (await prisma.temporaryServerGroup.findMany({ where: vs, orderBy: { cldbid: 'asc' } })).map((r) => r.sgid),
    queue: await prisma.supportQueue.findFirst({ where: vs }).then((q) => { const s = json(q!.settings); return [q!.channelId, s.vipGroupIds, s.supporterGroupIds, s.afkChannelIds, s.name]; }),
    raid: json((await prisma.raidProtection.findFirst({ where: vs }))!.settings),
    ranks: json((await prisma.rankSystem.findFirst({ where: vs }))!.settings),
    portal: json((await prisma.portalSettings.findFirst({ where: vs }))!.settings),
    ownChannel: await prisma.portalChannel.findFirst({ where: vs }).then((c) => [c!.cid, c!.channelUid]),
    moderation: json((await prisma.moderationSettings.findFirst({ where: vs }))!.settings),
    counts: (await prisma.appSetting.findMany({ where: { key: { startsWith: `online_count_filter:1:${sid}:` } } })).map((r) => json(r.value).excludedGroups),
    tile: json((await prisma.userSetting.findFirst({ where: { key: 'onlineGroups' } }))!.value)[`1:${sid}`],
    bot: (await prisma.musicBot.findFirst({ where: { name: `Radio ${sid}` } }))!.defaultChannel,
    widget: await prisma.widget.findFirst({ where: { virtualServerId: sid } }).then((w) => [w!.visibleChannels, w!.bannerChannels]),
    flow: [f.version, ...json(f.flowData).nodes.map((n: any) => Object.values(n.config)[0])],
  };
}

const live = { uid: 'uid-1', port: 9987, defaultServerGroup: 9, onlyServer: true };
const placesOf = async (kind: 'serverGroup' | 'channel', oldId: number, newId?: number) => referencesTo(await loadReferences(prisma, 1, 1, live), kind, [oldId], newId);

before(async () => {
  const file = path.join(dir, 'ts6webui.db');
  freshDatabase(file).close();
  prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });
  await fill(1);
  await fill(2);
  await prisma.userSetting.create({ data: { userId: 2, key: 'onlineGroups', value: JSON.stringify({ '1:1': [{ sgid: 10, limit: 5 }], '1:2': [{ sgid: 10, limit: 5 }], '2:1': [{ sgid: 10, limit: 5 }] }) } });
  await prisma.botCommandPermission.create({ data: { serverConfigId: 1, command: 'play', allowedGroupIds: '6, 10' } });
  await prisma.botCommandAdminGroup.create({ data: { serverConfigId: 1, groupId: '10' } });
  const ids = await RestoredIds.load(prisma, 1, 1, 'uid-1');
  await ids.add({ uid: 'uid-1', name: '' }, 'serverGroup', 10, 20, 'VIP', 'admin');
  await ids.add({ uid: 'uid-1', name: '' }, 'channel', 3, 50, 'Support', 'admin');
});
after(async () => { await prisma.$disconnect(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('referencesTo', () => {
  it('lists every place naming a server group, and says which cannot take the new id', async () => {
    const refs = await placesOf('serverGroup', 10, 20);
    assert.deepEqual(refs.map((r) => `${r.where}|${r.detail}|${r.field ?? ''}${r.blocked ? ` !${r.blocked}` : ''}`), [
      'protected-group||rows', 'temporary-group|2|', 'support-queue|Help|vipGroupIds', 'support-queue|Help|supporterGroupIds',
      'raid-protection||exemptGroupIds', 'raid-protection||notifyGroupIds !taken', 'raid-protection||restrictGroupId',
      'rank-system||tiers', 'portal||allowedGroups', 'portal||features.groups.groups', 'portal||features.groups.selectable', 'moderation||punishmentGroupIds', 'moderation||rules',
      'online-count||dashboard.excludedGroups', 'online-count||widgets.excludedGroups', 'dashboard-tile|testbotop|1:1',
      'command-permission|play|allowedGroupIds', 'command-admin-group||rows',
      'flow|Welcome / Give VIP|groupId', 'flow|Welcome / VIP?|expression !by-hand',
    ]);
    assert.equal(new Set(refs.map((r) => r.key)).size, refs.length, 'a key names one place');
    assert.deepEqual(await placesOf('serverGroup', 99), []);
  });

  it('channels, with only the music bot on this server; a tier cannot be the default group', async () => {
    assert.deepEqual((await placesOf('channel', 3, 50)).map((r) => `${r.where}|${r.detail}|${r.field ?? ''}`), [
      'support-queue|Help|channelId', 'support-queue|Help|afkChannelIds', 'rank-system||channelMultipliers',
      'portal||features.channel.parentChannelId', 'portal-channel|Anna|cid',
      'music-bot|Radio 1|defaultChannel', 'widget|W1|visibleChannels', 'widget|W1|bannerChannels', 'flow|Welcome / Move|channelId',
    ]);
    const tier = (await loadReferences(prisma, 1, 1, { ...live, defaultServerGroup: 20 }));
    assert.equal(referencesTo(tier, 'serverGroup', [10], 20).find((r) => r.where === 'rank-system')!.blocked, 'not-allowed');
  });

  it('settings of the whole connection are only switchable when it has one virtual server', async () => {
    const refs = referencesTo(await loadReferences(prisma, 1, 1, { ...live, onlyServer: false }), 'serverGroup', [10]);
    assert.deepEqual(refs.filter((r) => r.blocked === 'several-servers').map((r) => r.where), ['command-permission', 'command-admin-group']);
  });
});

describe('switchRestoredIds', () => {
  it('switches exactly the named places of this server, one flow version, and tells the services', async () => {
    const before1 = await state(1);
    const before2 = await state(2);
    const told: string[] = [];
    const services = {
      username: 'admin',
      botEngine: { reloadFlow: async (id: number) => { told.push(`flow ${id}`); } },
      raid: { reload: async (c: number, s: number) => { told.push(`raid ${c}:${s}`); } },
      ranks: { reload: async (c: number, s: number) => { told.push(`ranks ${c}:${s}`); } },
      voiceBots: { getBot: () => ({ updateConfig: (v: any) => told.push(`bot ${v.defaultChannel}`) }) } as any,
      widgetCache: { delete: (t: string) => told.push(`widget ${t}`), clear: () => { told.push('all widgets'); } },
    };
    const all = async (kind: 'serverGroup' | 'channel', id: number) => (await placesOf(kind, id)).map((r) => r.key);
    const groupKeys = (await all('serverGroup', 10)).filter((k) => !k.startsWith('command-admin-group'));
    const outcomes = await switchRestoredIds(ts, prisma, 1, 1, [
      { kind: 'serverGroup', oldId: 10, places: [...groupKeys, 'flow:999:n1:groupId'] },
      { kind: 'channel', oldId: 3, places: await all('channel', 3) },
    ], services);

    assert.deepEqual(outcomes.filter((o) => o.status !== 'switched').map((o) => `${o.where}|${o.field ?? ''}|${o.status}|${o.reason}`), [
      'raid-protection|notifyGroupIds|skipped|taken', 'flow|expression|skipped|by-hand', 'flow||skipped|gone',
    ]);
    assert.ok(outcomes.every((o) => o.newId === (o.kind === 'channel' ? 50 : 20)));
    const now = await state(1);
    assert.deepEqual(now, {
      ...before1,
      protected: [20],
      temporary: [20, 20, 10],
      queue: [50, [20], [9, 20], [50], 'Help'],
      raid: { ...before1.raid, exemptGroupIds: [20], notifyGroupIds: [10, 20], restrictGroupId: 20 },
      ranks: { ...before1.ranks, tiers: [{ hours: 5, groupId: 20 }], channelMultipliers: [{ channelId: 50, factor: 0 }] },
      portal: { ...before1.portal, allowedGroups: [20], features: { groups: { enabled: true, groups: [20], selectable: [9, 20], maxSelected: 1 }, channel: { ...before1.portal.features.channel, parentChannelId: 50 } } },
      ownChannel: [50, ''],
      moderation: { punishmentGroupIds: [9, 20], rules: [{ action: 'group', sgid: 20 }, { action: 'ban', sgid: null }] },
      counts: [[20], [20]],
      tile: [{ sgid: 20, limit: 5 }],
      bot: '50',
      widget: ['[1,50]', '[50]'],
      flow: [2, '20', '50', flow().nodes[2].config.expression],
    });
    assert.deepEqual(await state(2), before2, 'the same numbers on the other virtual server stay');
    assert.equal((await prisma.botCommandPermission.findFirst())!.allowedGroupIds, '6,20');
    assert.equal((await prisma.botCommandAdminGroup.findFirst())!.groupId, '10', 'not ticked, so as it was');
    const versions = await prisma.botFlowVersion.findMany();
    assert.deepEqual(versions.map((v) => [v.createdBy, v.source]), [['admin', 'save']]);
    assert.deepEqual(told.sort(), ['all widgets', 'bot 50', 'flow 1', 'raid 1:1', 'ranks 1:1', 'widget t1']);
  });

  it('refuses without one clear new id: old one still there, never restored, restored twice', async () => {
    const key = 'command-admin-group:all:rows';
    const adminGroup = async () => (await prisma.botCommandAdminGroup.findFirst())!.groupId;
    const run = async (oldId: number) => (await switchRestoredIds(ts, prisma, 1, 1, [{ kind: 'serverGroup', oldId, places: [key] }], {})).map((o) => `${o.status}:${o.reason}`);
    const ids = await RestoredIds.load(prisma, 1, 1, 'uid-1');
    await ids.add({ uid: 'uid-1', name: '' }, 'serverGroup', 9, 20, 'x', 'admin');
    assert.deepEqual(await run(9), ['skipped:still-exists']);
    assert.deepEqual(await run(77), ['skipped:no-new-id']);
    ts.groups.push(21);
    await ids.add({ uid: 'uid-1', name: '' }, 'serverGroup', 10, 21, 'x', 'admin');
    assert.deepEqual(await run(10), ['skipped:ambiguous']);
    assert.equal(await adminGroup(), '10');
    ts.groups = ts.groups.filter((g) => g !== 21); // the second one is deleted again: clear once more
    assert.deepEqual(await run(10), ['switched:undefined']);
    assert.equal(await adminGroup(), '20');
    // The restored one is deleted too and restored from the same snapshot again: what names 20 by now is still found under 10.
    ts.groups = [...ts.groups.filter((g) => g !== 20), 22];
    await ids.add({ uid: 'uid-1', name: '' }, 'serverGroup', 10, 22, 'x', 'admin');
    const again = await RestoredIds.load(prisma, 1, 1, 'uid-1');
    assert.deepEqual(again.former('serverGroup', 10, (id) => ts.groups.includes(id)), [10, 20, 21]);
    assert.deepEqual(await run(10), ['switched:undefined']);
    assert.equal(await adminGroup(), '22');
  });

  it('a record changed in the meantime is not overwritten', async () => {
    const refs = await loadReferences(prisma, 1, 2, { ...live, port: 9988 });
    await prisma.raidProtection.updateMany({ where: { sid: 2 }, data: { settings: JSON.stringify({ ...RAID_DEFAULTS, exemptGroupIds: [10, 11] }) } });
    const { switchReferences } = await import('./id-references.js');
    const [o] = await switchReferences(refs, [{ kind: 'serverGroup', oldId: 10, newId: 20, places: refs.flatMap((h) => h.find('serverGroup', 10)).filter((p) => p.field === 'exemptGroupIds').map((p) => p.key) }], {});
    assert.equal(o.status, 'failed');
    assert.match(o.message!, /changed at the same time/);
    assert.deepEqual((await state(2)).raid.exemptGroupIds, [10, 11]);
  });
});

describe('RestoredIds', () => {
  it('follows a restored object that was deleted and restored again; another server has its own entries', async () => {
    const ids = await RestoredIds.load(prisma, 1, 3, 'uid-3');
    await ids.add({ uid: 'uid-3', name: '' }, 'channel', 5, 6, 'a', 'x');
    await ids.add({ uid: 'uid-3', name: '' }, 'channel', 6, 7, 'a', 'x');
    await ids.add({ uid: 'uid-other', name: '' }, 'channel', 5, 9, 'b', 'x');
    const again = await RestoredIds.load(prisma, 1, 3, 'uid-3');
    const at = (uid: string, id: number, ...live: number[]) => again.current(uid, 'channel', id, (x) => live.includes(x));
    assert.equal(at('uid-3', 5, 7, 9), 7);
    assert.equal(at('uid-3', 5, 6, 7), 6);
    assert.equal(at('uid-3', 5, 9), undefined);
    assert.equal(at('uid-other', 5, 7, 9), 9);
    assert.equal(again.current('uid-3', 'serverGroup', 5, () => true), undefined);
    assert.equal((await RestoredIds.load(prisma, 1, 3, 'uid-new')).current('uid-3', 'channel', 5, () => true), undefined, 'the connection points at another server now');
  });

  it('lists every entry of a virtual server, newest first, with where it is from and whether it is still there', async () => {
    const ids = await RestoredIds.load(prisma, 1, 1, 'uid-1');
    ts.groups = [1, 9, 20];
    await ids.add({ uid: 'uid-1', name: '' }, 'serverGroup', 11, 20, 'own', 'admin');
    await ids.add({ uid: 'copy:uid-1', name: 'Old server' }, 'channel', 7, 999, 'gone', 'admin');
    const [newest, own] = await listRestoredIds(ts, prisma, 1, 1);
    assert.deepEqual([newest.name, newest.fromOtherServer, newest.sourceName, newest.exists], ['gone', true, 'Old server', false]);
    assert.deepEqual([own.name, own.fromOtherServer, own.newId, own.exists, own.createdBy], ['own', false, 20, true, 'admin']);
    assert.ok(!JSON.stringify(newest).includes('uid-1'), 'the unique ids stay in the manager');
  });
});
