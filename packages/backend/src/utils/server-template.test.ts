// Server templates: what the file leaves out, and what a run would change on the target. Creating and
// setting go through migrate and resetItems, which have their own tests; the live runs are in the PR.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { flowToTemplate } from '@ts6/common';
import type { ServerTemplateFile, ServerTemplateMode } from '@ts6/common';
import { compareSnapshots, readSnapshot, type ParsedSnapshot, type SnapshotChannel } from './ts-snapshot.js';
import { applyServerTemplate, exportServerTemplate, flowForServer, readServerTemplate, templateHash, templateSnapshot } from './server-template.js';
import { fakePrisma, listCommand, serverAnswer } from './snapshot-restore.test-helpers.js';

const fixture = readSnapshot(JSON.parse(fs.readFileSync(new URL('./__fixtures__/snapshots/a.json', import.meta.url), 'utf8')));
const perm = (value: number, negated = false, skip = false) => ({ value, negated, skip });
const plain = { channel_flag_password: '0', channel_flag_default: '0', channel_flag_permanent: '1', channel_codec: '4', channel_codec_quality: '6', channel_maxclients: '-1', channel_flag_maxclients_unlimited: '1', channel_banner_mode: '0' };
const channel = (id: number, pid: number, order: number, name: string, fields: Record<string, string> = {}, perms: SnapshotChannel['perms'] = new Map()): [number, SnapshotChannel] => {
  const empty = Object.fromEntries(Object.keys([...fixture.channels.values()][0].fields).map((f) => [f, '']));
  return [id, { id, pid, order, fields: { ...empty, ...plain, channel_name: name, ...fields }, perms }];
};
const source: ParsedSnapshot = {
  ...fixture,
  server: { virtualserver_name: 'Original', virtualserver_welcomemessage: 'Hi [url=client://5/abc~Bob]Bob[/url]', virtualserver_maxclients: '20', virtualserver_hostbanner_gfx_url: 'https://u:p@a.de/b.png?token=x', virtualserver_icon_id: '77', virtualserver_default_server_group: '9' },
  serverGroups: new Map([[9, { id: 9, name: 'Team', perms: new Map([['i_client_talk_power', perm(40, true, true)], ['i_icon_id', perm(4711)]]) }], [6, { id: 6, name: 'Admin', perms: new Map([['i_icon_id', perm(300)]]) }]]),
  channelGroups: new Map([[5, { id: 5, name: 'Chef', perms: new Map() }]]),
  channels: new Map([
    channel(12, 10, 0, 'Below', { channel_flag_password: '1' }),
    channel(11, 0, 10, 'Second', { channel_banner_gfx_url: 'ts3image://a.de:9987?channel=11&path=%2Fx.png', channel_description: '![x](ts3image://a) [Lobby](channelid://10) https://b.de' }),
    channel(10, 0, 0, 'First', { channel_flag_default: '1' }, new Map([['i_channel_needed_join_power', perm(7)]])),
  ]),
  serverGroupMembers: new Map([[9, [2, 3]]]), channelGroupMembers: new Map(), clientPerms: new Map(), channelClientPerms: new Map(),
};
const node = (id: string, type: string, config: Record<string, unknown>) => ({ id, type, config, x: 0, y: 0 });
const flow = {
  name: 'Flow',
  asTemplate: async (prepare: (f: any) => void) => {
    const data = { nodes: [node('a', 'action_move', { cid: '12' }), node('b', 'action_groupRemove', { groupId: '9' }), node('c', 'condition', { expression: 'event.ctid == 11' }), node('d', 'action_voiceStop', { botId: '9' }), node('e', 'action_idleKicker', { exemptGroupIds: '6,999' })], edges: [] };
    prepare(data);
    return flowToTemplate(data, { name: 'Flow' }).template;
  },
};
const exported = () => exportServerTemplate(source, 'My template', true, [flow]);

describe('exportServerTemplate', () => {
  it('holds no client, secret, picture or id of the server and says what is missing', async () => {
    const { template, leftOut } = await exported();
    const text = JSON.stringify(template);
    assert.doesNotMatch(text, /Bob~|client:|channelid:|ts3image|4711|u:p@|token=x|"77"|999/);
    assert.deepEqual(leftOut, { members: 2, channelMembers: 0, clientPermissions: 0, passwords: 1, icons: 1, banners: 1, links: 3, flows: [] });
    assert.deepEqual(template.channels.map((c) => [c.ref, c.parent, c.fields.channel_name, c.password, c.default]), [[1000001, 0, 'First', undefined, true], [1000002, 1000001, 'Below', true, undefined], [1000003, 0, 'Second', undefined, undefined]]);
    assert.equal(template.channels[2].fields.channel_description, ' Lobby https://b.de');
    assert.deepEqual(template.server, { settings: { virtualserver_welcomemessage: 'Hi Bob', virtualserver_maxclients: '20', virtualserver_hostbanner_gfx_url: 'https://a.de/b.png?token=' }, defaultServerGroup: 1000001 });
  });

  it('names a storage quota only where a channel has one: older managers refuse a file that does', async () => {
    const channels = new Map([channel(1, 0, 0, 'None', { channel_storage_quota: '4294967295' }), channel(2, 0, 1, 'Some', { channel_storage_quota: '25' })]);
    const { template } = await exportServerTemplate({ ...source, channels }, 'x', false, []);
    assert.deepEqual(template.channels.map((c) => c.fields.channel_storage_quota), [undefined, '25']);
  });

  it('is read back as the same groups and channels', async () => {
    const template = readServerTemplate(JSON.parse(JSON.stringify((await exported()).template)));
    const { objects } = compareSnapshots(source, templateSnapshot(template), true);
    assert.deepEqual(objects.filter((o) => o.kind !== 'server').map((o) => [o.name, ...o.fields.map((f) => f.field), ...o.perms.map((p) => p.perm)]), [['Team', 'i_icon_id'], ['Second', 'channel_description', 'channel_banner_gfx_url']]);
  });
});

it('readServerTemplate refuses what could not come out of an export', async () => {
  const { template } = await exported();
  const refused = (change: (t: any) => void) => {
    const t = JSON.parse(JSON.stringify(template));
    change(t);
    assert.throws(() => readServerTemplate(t), { code: 'TEMPLATE_INVALID' });
  };
  refused((t) => { t.format = 'x'; });
  refused((t) => { t.formatVersion = 2; });
  refused((t) => { t.serverGroups[0].perms['a b'] = 1; });
  refused((t) => { t.serverGroups[0].perms.b_x = '1'; });
  refused((t) => { t.serverGroups[1].name = t.serverGroups[0].name; });
  refused((t) => { t.channelGroups[0].ref = 5; });
  refused((t) => { t.channels[0].fields.channel_password = 'x'; });
  refused((t) => { t.channels.reverse(); });
  refused((t) => { t.server.settings.virtualserver_password = 'x'; });
  refused((t) => { t.server.defaultServerGroup = 1000099; });
  refused((t) => { t.flows[0].flow.nodes[0].type = 'x'; });
  assert.doesNotThrow(() => readServerTemplate(template));
});

it('names no client, song, radio station or queue in the flows of the file', async () => {
  const uid = `${'aB3+'.repeat(10)}xyz=`;
  const old = `${'aB3+'.repeat(6)}xyz=`;
  const { template } = await exportServerTemplate(source, 'x', false, [{ name: 'F', asTemplate: async (prepare) => {
    const data = { nodes: [
      node('a', 'condition', { expression: `event.invokeruid == '${uid}' || event.uid == "${old}"` }), node('b', 'action_rankBonus', { clientDbId: 77, hours: '3' }),
      node('c', 'action_voicePlay', { botId: '{{temp.bot}}', songId: '55', playlistId: '{{temp.list}}' }), node('d', 'action_supportEnqueue', { queueId: '66' }),
      node('e', 'action_webquery', { command: `clientdbedit cldbid=88 uid=${uid} cpw=geheim`, params: { cldbid: '99', url: `client://0/${uid}~x` } }),
    ], edges: [] };
    prepare(data);
    return flowToTemplate(data, { name: 'F' }).template;
  } }]);
  const file = readServerTemplate(JSON.parse(JSON.stringify(template))).flows![0];
  assert.deepEqual(file.flow.nodes.map((n) => n.config), [
    { expression: `event.invokeruid == 'CLIENT_UID' || event.uid == "CLIENT_UID"` }, { clientDbId: '', hours: '3' }, { botId: '{{temp.bot}}', songId: '', playlistId: '{{temp.list}}' }, { queueId: '' },
    { command: 'clientdbedit cldbid= uid=CLIENT_UID cpw=', params: { cldbid: '', url: 'client://0/CLIENT_UID~x' } },
  ]);
  const { open } = flowForServer(file, { serverGroup: new Map(), channelGroup: new Map(), channel: new Map() });
  assert.deepEqual(open.map((o) => `${o.node}.${o.field}`).sort(), ['action_rankBonus.clientDbId', 'action_supportEnqueue.queueId', 'action_voicePlay.songId', 'action_webquery.command', 'action_webquery.params.cldbid', 'action_webquery.params.url', 'condition.expression']);
});

describe('applyServerTemplate', () => {
  const target = (channels: ParsedSnapshot['channels']): ParsedSnapshot => ({
    ...source, server: { virtualserver_name: 'New', virtualserver_maxclients: '20', virtualserver_default_server_group: '8' }, channels, channelGroups: new Map(),
    serverGroups: new Map([[70, { id: 70, name: 'Team', perms: new Map([['i_client_talk_power', perm(40)], ['b_old', perm(1)], ['i_icon_id', perm(5000)]]) }]]),
  });
  const apply = async (template: ServerTemplateFile, live: ParsedSnapshot, dryRun = true, mode: ServerTemplateMode = 'full', refuse: (command: string, p: any) => void = () => undefined, prisma = fakePrisma()) => {
    const sent: Array<[string, any]> = [];
    const client: Parameters<typeof applyServerTemplate>[0] = { executeJsonBody: listCommand((sid, command, row) => client.execute(sid, command, row)), execute: async (_sid: number, command: string, p: any = {}): Promise<any> => {
      if (command === 'servergrouplist') return [...live.serverGroups.values()].map((g) => ({ sgid: String(g.id), name: g.name, type: '1' }));
      if (command === 'channellist') return [...live.channels.values()].map((c) => ({ cid: String(c.id), pid: String(c.pid), channel_name: c.fields.channel_name, channel_order: String(c.order) }));
      const server = serverAnswer(command, 'target');
      if (server) return server;
      if (!command.endsWith('list')) sent.push([command, p]);
      refuse(command, p);
      const id = ({ channelcreate: 'cid', servergroupadd: 'sgid', channelgroupadd: 'cgid' } as Record<string, string>)[command];
      return id ? { [id]: String(100 + sent.length) } : [];
    } };
    return { ...await applyServerTemplate(client, prisma, 1, 1, template, async () => live, { dryRun, username: 'x', server: true, mode, channels: [{ id: 1000002, password: 'new' }] }), sent };
  };
  const threeChannels = async () => (await exportServerTemplate({ ...source, channels: new Map([channel(10, 0, 0, 'A'), channel(11, 0, 10, 'B'), channel(12, 0, 11, 'C')]) }, 'Three', false, [])).template;
  const there = new Map([channel(4, 0, 0, 'Second'), channel(5, 0, 4, 'First', { channel_maxclients: '5' }), channel(6, 5, 0, 'Below'), channel(3, 0, 5, 'Default Channel', { channel_flag_default: '1' })]);

  it('says what it would create and change, and changes nothing', async () => {
    const { template } = await exported();
    const { result, sent, aligned } = await apply(template, target(there));
    assert.deepEqual(sent, []);
    assert.deepEqual(result.outcomes.filter((o) => o.status === 'ready').map((o) => o.name), ['Admin', 'Chef']);
    assert.deepEqual(result.passwords, [1000002]);
    assert.deepEqual(result.changes.map((c) => [c.name, c.key, c.to === null || typeof c.to === 'string' ? c.to : c.to.value]), [
      ['Team', 'i_client_talk_power', 40], ['Team', 'b_old', null], // its own picture is none of the template's business
      ['First', 'i_channel_needed_join_power', 7], ['Second', 'channel_description', ' Lobby https://b.de'],
      ['Below', 'channel_flag_password', '1'], ['First', 'channel_flag_default', '1'], ['First', 'below', ''], // "Second" is right below it then
      ['', 'virtualserver_welcomemessage', 'Hi Bob'], ['', 'virtualserver_hostbanner_gfx_url', 'https://a.de/b.png?token='], ['', 'virtualserver_default_server_group', 'Team'],
    ]);
    assert.deepEqual([...aligned[0].perms.keys()], ['i_client_talk_power']);
  });

  it('sends each change with the ids of the target', async () => {
    const { template } = await exported();
    const { sent } = await apply(template, target(there), false);
    for (const line of [
      ['servergroupaddperm', { sgid: 70, permsid: 'i_client_talk_power', permvalue: 40, permnegated: 1, permskip: 1 }], ['channeledit', { cid: 6, channel_password: 'new' }],
      ['channeledit', { cid: 5, channel_flag_default: 1 }], ['channeledit', { cid: 5, channel_order: 0 }], ['serveredit', { virtualserver_default_server_group: 70 }],
    ]) assert.ok(sent.some((s) => JSON.stringify(s) === JSON.stringify(line)), JSON.stringify(line));
  });

  it('never makes a channel temporary: TeamSpeak would delete it at once', async () => {
    const { template } = await exported();
    const type = (permanent: string, semi: string) => ({ channel_flag_permanent: permanent, channel_flag_semi_permanent: semi });
    const [first, below, second] = template.channels;
    Object.assign(first.fields, type('0', '1'));
    Object.assign(below.fields, type('0', '0'));
    Object.assign(second.fields, type('1', '0'));
    const { sent, result } = await apply(template, target(new Map([channel(4, 0, 0, 'Second', type('0', '1')), channel(5, 0, 4, 'First', type('1', '0')), channel(6, 5, 0, 'Below', type('1', '0'))])), false);
    const flags = sent.filter(([, p]) => 'channel_flag_permanent' in p || 'channel_flag_semi_permanent' in p).map(([, p]) => [p.cid, p.channel_flag_permanent, p.channel_flag_semi_permanent].join());
    assert.deepEqual([...new Set(flags)].sort(), ['4,1,0', '5,0,1']);
    assert.ok(!result.changes.some((c) => c.name === 'Below' && c.key.endsWith('permanent')), 'nothing to change on the one that is permanent already');
  });

  it('does not set the password of a channel it has just created again', async () => {
    const { template } = await exported();
    const { sent, result } = await apply(template, target(new Map([...there].filter(([id]) => id !== 6))), false);
    assert.deepEqual(sent.filter(([, p]) => p.channel_password).map(([command]) => command), ['channelcreate']);
    assert.equal(result.outcomes.find((o) => o.name === 'Below')?.status, 'created');
    assert.ok(!result.changes.some((c) => c.key === 'channel_flag_password'));
  });

  it('leaves what a server has besides, and only puts the channels of the template in their order among it', async () => {
    const { template } = await exported();
    const live = target(new Map([channel(1, 0, 0, 'X'), channel(4, 0, 1, 'Second'), channel(2, 0, 4, 'Y'), channel(5, 0, 2, 'First'), channel(3, 0, 5, 'Z')]));
    const { sent, result } = await apply(template, live, false);
    assert.deepEqual(sent.filter(([, p]) => 'channel_order' in p), [['channeledit', { cid: 4, channel_order: 5 }]]);
    assert.ok(!sent.some(([command, p]) => command.includes('del') && !command.endsWith('delperm') || [1, 2, 3].includes(p.cid)), JSON.stringify(sent));
    assert.equal(result.outcomes.find((o) => o.name === 'Below')?.status, 'created');

    // With nothing of the template there: at the end, not above what is there.
    const others = await apply(template, target(new Map([channel(1, 0, 0, 'X'), channel(2, 0, 1, 'Y')])), false);
    assert.deepEqual(others.sent.filter(([command]) => command === 'channelcreate').map(([, p]) => [p.channel_name, p.channel_order === undefined]).slice(0, 2), [['First', true], ['Second', false]]);
    const fresh = await apply(template, target(new Map([channel(1, 0, 0, 'Default Channel')])), false);
    assert.equal(fresh.sent.find(([command]) => command === 'channelcreate')?.[1].channel_order, 0);
  });

  it('puts a new first channel above the ones of the template that are there, and the check says what moves', async () => {
    const template = await threeChannels();
    const lobby = target(new Map([channel(1, 0, 0, 'Lobby'), channel(5, 0, 1, 'B'), channel(6, 0, 5, 'C'), channel(3, 0, 6, 'AFK')]));
    const moves = (r: Awaited<ReturnType<typeof apply>>) => r.result.changes.filter((c) => c.key === 'below').map((c) => `${c.name} below ${c.to}`);
    assert.deepEqual(moves(await apply(template, lobby)), [], 'B and C stay where they are');
    assert.equal((await apply(template, lobby, false)).sent.find(([command]) => command === 'channelcreate')?.[1].channel_order, 1);
    // A new one in the middle: C is not right below it yet.
    assert.deepEqual(moves(await apply(template, target(new Map([channel(1, 0, 0, 'Lobby'), channel(6, 0, 1, 'C'), channel(5, 0, 6, 'A')])))), ['C below B']);
    // The ones that are there stand the other way round: the check names the one that the run moves.
    const turned = target(new Map([channel(1, 0, 0, 'Lobby'), channel(6, 0, 1, 'C'), channel(5, 0, 6, 'B')]));
    assert.deepEqual([moves(await apply(template, turned)), moves(await apply(template, turned, false))], [['C below B'], ['C below B']]);
  });

  it('leaves a channel that was moved under another one since where it is, and orders the rest without it', async () => {
    const template = await threeChannels();
    const live = target(new Map([channel(1, 0, 0, 'Lobby'), channel(4, 0, 1, 'A'), channel(6, 0, 4, 'C'), channel(5, 1, 0, 'B')]));
    const prisma = fakePrisma();
    await prisma.restoredId.create({ data: { serverConfigId: 1, virtualServerId: 1, sourceUid: `template:${templateHash(template)}:${templateSnapshot(template).uid}`, kind: 'channel', oldId: 1000002, newId: 5, name: 'B' } });
    const { sent, result } = await apply(template, live, false, 'full', undefined, prisma);
    assert.equal(result.outcomes.find((o) => o.name === 'B')?.newId, 5, 'it is known by its number');
    assert.deepEqual(sent.filter(([, p]) => 'channel_order' in p), []);
  });

  it('says that it stopped when TeamSpeak gave no answer to one command, and tries nothing after that', async () => {
    const template = await threeChannels();
    const silent = (wanted: string) => (command: string) => { if (command === wanted) throw Object.assign(new Error('no answer'), { code: -1 }); };
    const channels = await apply(template, target(new Map()), false, 'full', silent('channelcreate'));
    assert.match(channels.result.stopped ?? '', /no answer/);
    assert.equal(channels.sent.filter(([command]) => command === 'channelcreate').length, 1);
    assert.ok(!channels.sent.some(([command]) => command === 'channeledit' || command === 'serveredit'), JSON.stringify(channels.sent));
    const groups = await apply(template, target(new Map()), false, 'full', silent('servergroupadd'));
    assert.match(groups.result.stopped ?? '', /no answer/);
    assert.ok(!groups.sent.some(([command]) => command === 'channelcreate'));
    assert.deepEqual(groups.result.outcomes.filter((o) => o.kind === 'channel').map((o) => o.status), ['failed', 'failed', 'failed']);
  });

  it('only adds when asked to: a group or channel of the same name stays as it is', async () => {
    const { template } = await exported();
    const { sent, result } = await apply(template, target(there), false, 'add');
    assert.deepEqual([result.changes.filter((c) => c.kind !== 'server'), result.passwords], [[], []]);
    assert.ok(!sent.some(([command, p]) => p.sgid === 70 || p.cid <= 6 || command === 'channeledit'), JSON.stringify(sent));
    assert.deepEqual(result.outcomes.filter((o) => o.status === 'created').map((o) => o.name), ['Admin', 'Chef']);
  });

  it('points a flow at the ids of the target and names what is left to fill in', async () => {
    const { template } = await exported();
    const ids = { serverGroup: new Map([[1000001, 70], [1000002, 71]]), channelGroup: new Map(), channel: new Map([[1000002, 6], [1000003, 4]]) };
    const { flowData, open } = flowForServer(readServerTemplate(JSON.parse(JSON.stringify(template))).flows![0], ids);
    assert.deepEqual(flowData.nodes.map((n) => Object.values(n.config)[0]), ['6', '70', 'event.ctid == 4', '', '71']);
    assert.deepEqual(open, [{ node: 'action_voiceStop', field: 'botId' }, { node: 'condition', field: 'expression' }]);

    // a list that is only partly there on the target is named too
    const list = readServerTemplate(JSON.parse(JSON.stringify(template))).flows![0];
    list.inputs.find((i) => i.targets.some((x) => x.field === 'exemptGroupIds'))!.default = '1000002,1000001';
    const partly = flowForServer(list, { ...ids, serverGroup: new Map([[1000002, 71]]) });
    assert.equal(partly.flowData.nodes[4].config.exemptGroupIds, '71');
    assert.ok(partly.open.some((o) => o.field === 'exemptGroupIds'));
  });
});
