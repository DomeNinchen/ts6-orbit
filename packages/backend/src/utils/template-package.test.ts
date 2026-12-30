import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerTemplateChannel, ServerTemplateFile, ServerTemplateGroup } from '@ts6/common';
import { addEntries, arrangePackage, emptyPackage } from './template-package.js';
import { byName, flowForServer, readServerTemplate } from './server-template.js';

// Packages (#714): what comes from the library, and what the editor sends back.

const R = 1_000_000;
const group = (n: number, name: string, perms: ServerTemplateGroup['perms'] = {}): ServerTemplateGroup => ({ ref: R + n, name, perms });
const channel = (n: number, parent: number, name: string, more: Partial<ServerTemplateChannel> = {}): ServerTemplateChannel => ({ ref: R + n, parent: parent && R + parent, fields: { channel_name: name }, perms: {}, ...more });
const pack = (parts: Partial<ServerTemplateFile>): ServerTemplateFile => ({ ...emptyPackage('P'), ...parts });
let id = 0;
const entry = (kind: string, name: string, file: unknown) => ({ id: ++id, kind, name, file: JSON.stringify(file) });
const flow = (name: string, inputs: unknown[] = []) => ({
  format: 'ts6-flow-template', formatVersion: 1, id: 'f', name, version: '1.0.0', inputs, secrets: [],
  flow: { nodes: [{ id: 'g', type: 'action_groupAdd', config: { groupId: '' }, x: 0, y: 0 }], edges: [] },
});
const bot = (nickname: string) => ({ settings: { nickname }, station: null, avatar: null });
const tree = (file: ServerTemplateFile) => file.channels.map((c) => [c.ref - R, c.parent && c.parent - R, c.fields.channel_name]);
const groups = (file: ServerTemplateFile) => file.serverGroups.map((g) => [g.ref - R, g.name, g.perms.i_group_sort_id]);

describe('addEntries', () => {
  it('puts copies side by side under numbers of their own, groups where TeamSpeak will show them', () => {
    const file = emptyPackage('P');
    const results = addEntries(file, [
      entry('serverGroup', 'Late', pack({ serverGroups: [group(1, 'Late', { i_group_sort_id: 30 })] })),
      entry('serverGroup', 'Early', pack({ serverGroups: [group(1, 'Early', { i_group_sort_id: { value: 10, skip: true } })] })),
      entry('channelGroup', 'Host', pack({ channelGroups: [group(1, 'Host')] })),
      entry('channel', 'Games', pack({ channels: [channel(1, 0, 'Games'), channel(2, 1, 'Chess')] })),
      entry('channel', 'Talk', pack({ channels: [channel(1, 0, 'Talk'), channel(2, 1, 'Chess')] })),
      entry('musicBot', 'DJ', bot('DJ Orbit')),
      entry('flow', 'Greeter', flow('Greeter')),
      entry('channel', 'Talk', pack({ channels: [channel(1, 0, 'Talk')] })),
    ]);
    assert.deepEqual(results.map((r) => r.status), [...Array(7).fill('added'), 'skipped']);
    assert.deepEqual(groups(file).map(([, name]) => name), ['Early', 'Late']);
    assert.deepEqual(tree(file), [[4, 0, 'Games'], [5, 4, 'Chess'], [6, 0, 'Talk'], [7, 6, 'Chess']]);
    assert.doesNotThrow(() => readServerTemplate(JSON.parse(JSON.stringify(file))));
  });

  it('replaces what is there under the same name, in its place and with its number', () => {
    const file = pack({
      serverGroups: [group(1, 'Team', { b_old: 1 }), group(2, 'Other')], musicBots: [{ name: 'DJ', ...bot('Old name') }], flows: [flow('Greeter') as any],
      channels: [channel(3, 0, 'Games', { default: true }), channel(4, 3, 'Gone'), channel(5, 3, 'Chess'), channel(6, 5, 'Blitz'), channel(7, 0, 'Talk')],
    });
    const results = addEntries(file, [
      entry('serverGroup', 'Team', pack({ serverGroups: [group(1, 'Team', { b_new: 1 })] })),
      entry('channel', 'Games', pack({ channels: [channel(1, 0, 'Games'), channel(2, 1, 'New'), channel(3, 1, 'Chess'), channel(4, 3, 'Blitz')] })),
      entry('musicBot', 'DJ', bot('New name')), entry('flow', 'Greeter', { ...flow('Greeter'), version: '2.0.0' }),
    ]);
    assert.deepEqual(results.map((r) => r.status), Array(4).fill('replaced'));
    assert.deepEqual(file.serverGroups[0], group(1, 'Team', { b_new: 1 }));
    assert.deepEqual(tree(file), [[3, 0, 'Games'], [8, 3, 'New'], [5, 3, 'Chess'], [6, 5, 'Blitz'], [7, 0, 'Talk']]);
    assert.equal(file.channels[0].default, true);
    assert.deepEqual([file.musicBots![0].settings.nickname, file.musicBots!.length, file.flows![0].version], ['New name', 1, '2.0.0']);
  });

  it('replaces a whole tree also in a file that lists its channels level by level', () => {
    const file = pack({ channels: [channel(1, 0, 'Games'), channel(2, 0, 'Talk'), channel(3, 1, 'Chess'), channel(4, 2, 'Lobby')] });
    addEntries(file, [entry('channel', 'Talk', pack({ channels: [channel(1, 0, 'Talk'), channel(2, 1, 'Quiet')] }))]);
    assert.deepEqual(tree(file), [[1, 0, 'Games'], [3, 1, 'Chess'], [2, 0, 'Talk'], [5, 2, 'Quiet']]);
  });

  it('lists what a flow loses on its way as still to fill in', () => {
    const file = emptyPackage('P');
    const lost = flow('F', [{ key: 'servergroup1', type: 'servergroup', label: 'x', default: '6', multiple: true, required: false, targets: [{ node: 'g', field: 'groupId' }] }]);
    lost.flow!.nodes.push({ id: 'v', type: 'action_voicePlay', position: { x: 0, y: 0 }, config: { songId: '12' } } as any);
    addEntries(file, [entry('flow', 'F', lost)]);
    const { flowData, open } = flowForServer(file.flows![0], { serverGroup: new Map(), channelGroup: new Map(), channel: new Map() });
    assert.deepEqual(open.map((o) => o.field), ['groupId', 'songId']);
    assert.equal(flowData.nodes.find((n: any) => n.id === 'v')!.config.songId, '');
  });

  it('links a flow to the objects it knows by name, whichever comes first; the rest is looked up on the server', () => {
    const file = emptyPackage('P');
    const input = (key: string, type: string, names: string[]) => ({ key, type, label: key, default: '12', names, targets: [{ node: 'g', field: key }] });
    addEntries(file, [entry('flow', 'F', flow('F', [input('groupId', 'servergroup', ['Team']), input('cid', 'channel', ['Lobby']), input('botId', 'bot', ['DJ'])]))]);
    assert.deepEqual(file.flows![0].inputs.map((i) => i.default), [undefined, undefined, undefined], 'an id of another server means nothing here');
    addEntries(file, [entry('serverGroup', 'Team', pack({ serverGroups: [group(1, 'Team')] }))]);
    assert.deepEqual(file.flows![0].inputs.map((i) => i.default), [String(R + 1), undefined, undefined]);

    const ids = { serverGroup: new Map([[R + 1, 70]]), channelGroup: new Map(), channel: new Map() };
    const found = flowForServer(file.flows![0], ids, { channel: byName([{ id: 5, name: 'Lobby' }]), bot: byName([{ id: 8, name: 'DJ' }]) });
    assert.deepEqual([found.flowData.nodes[0].config, found.open], [{ groupId: '70', cid: '5', botId: '8' }, []]);
    // Two of the name could be either: left to the admin.
    const unsure = flowForServer(file.flows![0], ids, { channel: byName([{ id: 5, name: 'Lobby' }, { id: 6, name: 'Lobby' }]) });
    assert.deepEqual(unsure.open.map((o) => o.field), ['cid', 'botId']);

    const without = arrangePackage(file, { serverGroups: [] });
    addEntries(without, [entry('channelGroup', 'Host', pack({ channelGroups: [group(1, 'Host')] }))]);
    assert.deepEqual([without.channelGroups[0].ref, without.flows![0].inputs[0].default], [R + 2, undefined], 'never another object under the old number');
  });
});

describe('arrangePackage', () => {
  const file = pack({
    serverGroups: [group(1, 'A', { i_group_sort_id: 10 }), group(2, 'B', { i_group_sort_id: 20 }), group(3, 'C', { i_group_sort_id: 20 }), group(4, 'D')],
    channels: [channel(5, 0, 'One'), channel(6, 5, 'Sub'), channel(7, 0, 'Two')], channelGroups: [group(8, 'Host')],
    flows: [flow('F1') as any, flow('F2') as any], musicBots: [{ name: 'DJ', ...bot('DJ Orbit') }],
    server: { settings: {}, defaultServerGroup: R + 2, defaultChannelGroup: R + 8 },
  });

  it('takes out what is not named and leaves the rest as it was', () => {
    const out = arrangePackage(file, { serverGroups: [R + 1, R + 3], flows: [1], musicBots: [], channels: [{ ref: R + 7, parent: 0 }] });
    assert.deepEqual(groups(out), [[1, 'A', 10], [3, 'C', 20]]);
    assert.deepEqual([out.flows!.map((f) => f.name), out.musicBots, tree(out), out.server], [['F2'], [], [[7, 0, 'Two']], { settings: {}, defaultChannelGroup: R + 8 }]);
    assert.deepEqual(arrangePackage(file, {}), file);
    assert.equal(arrangePackage(file, { server: false }).server, undefined);
  });

  it('writes a new order of groups into the permission TeamSpeak sorts by', () => {
    assert.deepEqual(groups(arrangePackage(file, { serverGroups: [R + 3, R + 2, R + 1, R + 4] })), [[3, 'C', 0], [2, 'B', 10], [1, 'A', 20], [4, 'D', 21]]);
  });

  it('moves channels with what is below them, and refuses a circle or a missing one', () => {
    const out = arrangePackage(file, { channels: [{ ref: R + 7, parent: 0 }, { ref: R + 6, parent: R + 5 }, { ref: R + 5, parent: R + 7 }] });
    assert.deepEqual(tree(out), [[7, 0, 'Two'], [5, 7, 'One'], [6, 5, 'Sub']]);
    for (const channels of [[{ ref: R + 5, parent: R + 6 }, { ref: R + 6, parent: R + 5 }], [{ ref: R + 6, parent: R + 5 }], [{ ref: 5, parent: 0 }], [{ ref: R + 5, parent: 0 }, { ref: R + 5, parent: 0 }]]) {
      assert.throws(() => arrangePackage(file, { channels }), { statusCode: 400 });
    }
  });

  it('renames and multiplies, each instance with everything below it and numbers of its own', () => {
    const out = arrangePackage(file, { changes: { serverGroups: { [R + 1]: { name: ' Team ', count: 3 } }, channelGroups: { [R + 1]: { name: 'never' } }, channels: { [R + 5]: { count: 2 }, [R + 6]: { name: 'Seat', count: 2 } } } });
    assert.deepEqual(out.serverGroups.map((g) => g.name), ['Team', 'Team 2', 'Team 3', 'B', 'C', 'D']);
    assert.deepEqual(out.serverGroups.slice(0, 3).map((g) => g.perms), Array(3).fill(file.serverGroups[0].perms));
    assert.deepEqual(out.channelGroups[0].name, 'Host', 'numbers of groups and channels are counted apart in a file');
    const depth = new Map([[0, '']]);
    assert.deepEqual(out.channels.map((c) => { const path = `${depth.get(c.parent)}/${c.fields.channel_name}`; depth.set(c.ref, path); return path; }),
      ['/One', '/One/Seat', '/One/Seat 2', '/One 2', '/One 2/Seat', '/One 2/Seat 2', '/Two']);
    const refs = [...out.serverGroups, ...out.channels].map((o) => o.ref);
    assert.equal(new Set(refs).size, refs.length);
    assert.deepEqual([file.serverGroups[0].name, file.channels.length], ['A', 3], 'the package itself stays');
    for (const change of [{ count: 0 }, { count: 51 }, { count: 1.5 }, { name: 5 as any }]) assert.throws(() => arrangePackage(file, { changes: { channels: { [R + 5]: change } } }), { statusCode: 400 });
    assert.throws(() => arrangePackage(pack({ channels: [1, 2, 3].map((n) => channel(n, n - 1, `C${n}`)) }), { changes: { channels: { [R + 1]: { count: 50 }, [R + 2]: { count: 50 }, [R + 3]: { count: 50 } } } }), /5000/);
  });
});
