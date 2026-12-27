import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { flowIdPlaces, switchFlowId, swapIdAt, type IdPlaceType } from '@ts6/common';

const node = (type: string, config: object, id = 'n1', label = type) => ({ id, type, label, config, x: 0, y: 0 });
/** Switches everything that can be and returns the flow; the places left out come as well. */
function switchAll(flow: any, type: IdPlaceType, from: number, to: number) {
  const places = flowIdPlaces(flow, type, from);
  const left = places.filter((p) => p.byHand || !switchFlowId(flow, p, type, from, to)).map((p) => p.field);
  return { fields: places.map((p) => p.field), left, flow };
}

describe('swapIdAt', () => {
  it('keeps text as text and other entries as they are', () => {
    const v = { list: [3, 10], csv: '7, 10', one: 10, text: '10', rows: [{ hours: 5, groupId: 10 }] };
    for (const [path, rowKey] of [['list'], ['csv'], ['one'], ['text'], ['rows', 'groupId']] as const) assert.equal(swapIdAt(v, path, 10, 20, rowKey), true);
    assert.deepEqual(v, { list: [3, 20], csv: '7,20', one: 20, text: '20', rows: [{ hours: 5, groupId: 20 }] });
  });

  it('changes nothing when the new id is in the list already', () => {
    const v = { list: [10, 20], csv: '10,20' };
    assert.equal(swapIdAt(v, 'list', 10, 20), false);
    assert.equal(swapIdAt(v, 'csv', 10, 20), false);
    assert.deepEqual(v, { list: [10, 20], csv: '10,20' });
  });
});

describe('flowIdPlaces', () => {
  it('finds fields, WebQuery parameters, rank rows, event filters and the template form; a server group is not a channel', () => {
    const flow = {
      nodes: [
        node('action_groupAdd', { groupId: '10' }, 'a'), node('action_afkMover', { exemptGroupIds: '7,10', exemptChannelIds: '10' }, 'b'),
        node('action_webquery', { command: 'servergroupaddclient', params: { sgid: '10', cldbid: '10' } }, 'c'),
        node('action_rankCheck', { ranks: '[{"hours":1,"groupId":"10"},{"hours":10,"groupId":"11"}]' }, 'd'),
        node('trigger_event', { eventName: 'notifyclientmoved', filters: { ctid: '10' } }, 'e'),
        node('action_message', { message: 'Room 10 is open' }, 'f'),
      ],
      edges: [], template: { id: 'afk', config: { groupIds: '10,12', channelId: '10', maxChannels: '10', channelAdminGroupId: '10' } },
    };
    const groups = switchAll(structuredClone(flow), 'servergroup', 10, 20);
    assert.deepEqual(groups.fields, ['groupId', 'exemptGroupIds', 'params.sgid', 'ranks', 'groupIds']);
    assert.deepEqual(groups.left, []);
    assert.deepEqual(groups.flow.nodes.map((n: any) => n.config), [
      { groupId: '20' }, { exemptGroupIds: '7,20', exemptChannelIds: '10' }, { command: 'servergroupaddclient', params: { sgid: '20', cldbid: '10' } },
      { ranks: '[{"hours":1,"groupId":"20"},{"hours":10,"groupId":"11"}]' }, flow.nodes[4].config, flow.nodes[5].config,
    ]);
    assert.deepEqual(groups.flow.template.config, { groupIds: '20,12', channelId: '10', maxChannels: '10', channelAdminGroupId: '10' });
    const channels = switchAll(structuredClone(flow), 'channel', 10, 30);
    assert.deepEqual(channels.fields, ['exemptChannelIds', 'filters.ctid', 'channelId']);
    assert.deepEqual(switchAll(structuredClone(flow), 'channelgroup', 10, 40).fields, ['channelAdminGroupId']);
  });

  it('finds what the engine reads too: lists with gaps or placeholders, a typed WebQuery command, sorting, more event fields', () => {
    const one = (type: string, config: any, kind: IdPlaceType) => {
      const r = switchAll({ nodes: [node(type, config)], edges: [] }, kind, 10, 20);
      return r.left.length ? 'left' : r.fields.length ? r.flow.nodes[0].config : 'none';
    };
    for (const [from, to] of [['7,10,', '7,20,'], ['7,,10', '7,,20'], ['10,{{global.vips}}', '20,{{global.vips}}']]) {
      assert.deepEqual(one('action_afkMover', { exemptGroupIds: from }, 'servergroup'), { exemptGroupIds: to });
    }
    assert.equal(one('action_groupAdd', { groupId: '{{temp.group10}}' }, 'servergroup'), 'none');
    assert.deepEqual(one('action_webquery', { command: 'servergroupaddclient sgid=10 cldbid=10' }, 'servergroup'), { command: 'servergroupaddclient sgid=20 cldbid=10' });
    assert.deepEqual(one('action_webquery', { command: 'channelmove cid=5 cpid=10 order=10' }, 'channel'), { command: 'channelmove cid=5 cpid=20 order=20' });
    assert.equal(one('action_webquery', { command: 'channelinfo cid=100' }, 'channel'), 'none');
    assert.equal(one('action_webquery', { command: 'servergroupaddclient sgid=10 cldbid=5' }, 'channel'), 'none');
    assert.deepEqual(one('action_channelCreate', { params: { channel_order: '10' } }, 'channel'), { params: { channel_order: '20' } });
    assert.deepEqual(one('trigger_event', { filters: { client_channel_group_id: '10' } }, 'channelgroup'), { filters: { client_channel_group_id: '20' } });
    assert.deepEqual(one('condition', { expression: 'temp.item.pid == "10"' }, 'channel'), { expression: 'temp.item.pid == "20"' });
    const rank = switchAll({ nodes: [], edges: [], template: { id: 'auto-rank', config: { ranks: '[{"hours":1,"groupId":10}]' } } }, 'servergroup', 10, 20);
    assert.equal(rank.flow.template.config.ranks, '[{"hours":1,"groupId":20}]');
  });

  it('conditions: switched where the number can only be this id, otherwise named for a look by hand', () => {
    const cond = (expression: string, type: IdPlaceType = 'servergroup') => {
      const r = switchAll({ nodes: [node('condition', { expression })], edges: [] }, type, 10, 20);
      return r.fields.length === 0 ? 'none' : r.left.length ? 'by hand' : r.flow.nodes[0].config.expression;
    };
    assert.equal(cond("hasGroup(event.client_servergroups,'10') or hasGroup(event.client_servergroups,'100')"), "hasGroup(event.client_servergroups,'20') or hasGroup(event.client_servergroups,'100')");
    assert.equal(cond('contains(event.client_servergroups, "10") == 0'), 'contains(event.client_servergroups, "20") == 0');
    assert.equal(cond("hasGroup(event.client_servergroups,'10') and temp.count > 10"), 'by hand');
    assert.equal(cond('temp.count > 10'), 'none');
    assert.equal(cond('event.ctid == 10'), 'none', 'a channel, not a group');
    assert.equal(cond('event.ctid == 10 and event.cfid != 10', 'channel'), 'event.ctid == 20 and event.cfid != 20');
    assert.equal(cond('event.ctid == 10.5', 'channel'), 'none');
    assert.equal(cond("hasGroup(event.client_servergroups,'10') or hasGroup(event.client_servergroups,'20')"), 'by hand', 'the new id is there already');
    const sw = switchAll({ nodes: [node('switch', { cases: ['event.ctid == 7', 'event.ctid == 10'] })], edges: [] }, 'channel', 10, 20);
    assert.deepEqual([sw.fields, sw.flow.nodes[0].config.cases], [['cases.1'], ['event.ctid == 7', 'event.ctid == 20']]);
  });
});
