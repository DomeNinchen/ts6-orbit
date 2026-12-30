// "Can client X do action Y to client Z?" and "What if?" against TeamSpeak's own decision: the planned
// changes are asked about, made for real, asked about again, and then the client sends the command itself.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { PermissionAction, PermissionVerdict, WhatIfChange, WhatIfRow, WhatIfWho } from '@ts6/common';
import { permissionRoutes } from '../routes/permissions.routes.js';
import { withBotRoutes } from '../routes/bot-routes.test-helpers.js';
import { connectUser, raiseFloodLimits, SID, ts } from './live-server.js';

const NO_RIGHT = 2568;
const q = (command: string, params: Record<string, unknown> = {}) => ts.execute(SID, command, params);
const list = async (command: string, params?: Record<string, unknown>): Promise<Array<Record<string, string>>> => { const r = await q(command, params); return Array.isArray(r) ? r : []; };

type User = Awaited<ReturnType<typeof connectUser>>;
const users = {} as Record<WhatIfWho, User>;
/** Server groups holding one value of i_client_poke_power each (in this order: the first has the lowest id), and the channels: the actor's, the target's, and a third one. */
const groups = {} as Record<'blank' | 'low' | 'high' | 'negated' | 'negatedHigh' | 'lowSkip' | 'highSkip' | 'highSkipLast' | 'guarded', number>;
const at = {} as Record<'actor' | 'target' | 'elsewhere', number>;
let operator: number;
let permNames: Map<number, string>;

before(async () => {
  await raiseFloodLimits();
  permNames = new Map((await list('permissionlist')).filter((p) => p.permid !== undefined).map((p) => [Number(p.permid), p.permname]));
  operator = Number((await list('channelgrouplist')).find((g) => g.type === '1' && g.name === 'Operator')!.cgid);
  const POKE = 'i_client_poke_power';
  for (const [name, permsid, permvalue, permnegated, permskip] of [
    ['blank', 'i_client_needed_poke_power', 0, 0, 0], ['highSkip', POKE, 50, 0, 1], ['low', POKE, 10, 0, 0], ['high', POKE, 50, 0, 0], ['negated', POKE, 20, 1, 0], ['negatedHigh', POKE, 45, 1, 0], ['lowSkip', POKE, 10, 0, 1], ['highSkipLast', POKE, 50, 0, 1],
    ['guarded', 'i_client_needed_poke_power', 40, 0, 0],
  ] as const) {
    groups[name] = Number((await q('servergroupadd', { name: `Perm ${name}` }))[0].sgid);
    await q('servergroupaddperm', { sgid: groups[name], permsid, permvalue, permnegated, permskip });
  }
  await q('servergroupaddperm', { sgid: groups.low, permsid: 'i_group_needed_member_add_power', permvalue: 40, permnegated: 0, permskip: 0 });
  for (const permsid of ['i_client_needed_private_textmessage_power', 'i_client_needed_kick_from_channel_power', 'i_client_needed_kick_from_server_power', 'i_client_needed_move_power', 'i_client_needed_ban_power', 'i_client_needed_permission_modify_power', 'i_group_needed_member_remove_power']) {
    await q('servergroupaddperm', { sgid: groups.guarded, permsid, permvalue: 40, permnegated: 0, permskip: 0 });
  }
  for (const name of ['actor', 'target', 'elsewhere'] as const) at[name] = Number((await q('channelcreate', { channel_name: `Perm ${name}`, channel_flag_permanent: 1 }))[0].cid);
  users.actor = await connectUser('Perm actor');
  users.target = await connectUser('Perm target');
  await q('servergroupaddclient', { sgid: groups.guarded, cldbid: users.target.cldbid });
  await backInPlace();
});
after(async () => { for (const u of Object.values(users)) await u.close(); ts.destroy(); });

async function backInPlace() {
  for (const who of ['actor', 'target'] as const) {
    const [now] = await list('clientinfo', { clid: users[who].clid });
    if (Number(now.cid) !== at[who]) await q('clientmove', { clid: users[who].clid, cid: at[who] });
  }
}

/** Makes a planned change on the server, or takes it back. */
async function make(c: WhatIfChange, undo = false): Promise<void> {
  const cldbid = 'who' in c ? users[c.who].cldbid : undefined;
  if (c.kind === 'group-member') { await q(undo ? 'servergroupdelclient' : 'servergroupaddclient', { sgid: c.sgid, cldbid }); return; }
  if (c.kind === 'channel-group-member') { await q('setclientchannelgroup', { cid: c.cid, cldbid, cgid: undo ? defaultChannelGroup : c.cgid }); return; }
  const object = { 'group-perm': 'servergroup', 'client-perm': 'client', 'channel-group-perm': 'channelgroup', 'channel-perm': 'channel', 'channel-client-perm': 'channelclient' }[c.kind];
  const target = { ...('sgid' in c ? { sgid: c.sgid } : {}), ...('cgid' in c ? { cgid: c.cgid } : {}), ...('cid' in c ? { cid: c.cid } : {}), ...(cldbid ? { cldbid } : {}), permsid: c.permsid };
  if (undo) { await q(`${object}delperm`, target); return; }
  await q(`${object}addperm`, { ...target, permvalue: c.value!.permvalue, permnegated: c.value!.permnegated ? 1 : 0, permskip: c.value!.permskip ? 1 : 0 });
}
let defaultChannelGroup: number;
before(async () => { defaultChannelGroup = Number((await list('serverinfo'))[0].virtualserver_default_channel_group); });

/** The command a TeamSpeak client sends for the action. */
function send(action: PermissionAction, extra: Record<string, number>) {
  const { clid, cldbid } = users.target;
  switch (action) {
    case 'poke': return users.actor.send('clientpoke', { clid, msg: 'hi' });
    case 'message-private': return users.actor.send('sendtextmessage', { targetmode: 1, target: clid, msg: 'hi' });
    case 'kick-channel': return users.actor.send('clientkick', { reasonid: 4, clid });
    case 'kick-server': return users.actor.send('clientkick', { reasonid: 5, clid });
    case 'move': return users.actor.send('clientmove', { clid, cid: extra.destination });
    case 'ban': return users.actor.send('banclient', { clid, time: extra.duration });
    case 'group-add': return users.actor.send('servergroupaddclient', { sgid: extra.sgid, cldbid });
    case 'group-remove': return users.actor.send('servergroupdelclient', { sgid: extra.sgid, cldbid });
  }
}

const seen = (v: PermissionVerdict<WhatIfRow>) => ({ verdict: v.verdict, checks: v.checks.map((c) => [c.have.permission, c.have.value, c.need?.value, c.ok]) });

const member = (...names: Array<keyof typeof groups>): WhatIfChange[] => names.map((name) => ({ kind: 'group-member', who: 'actor', sgid: groups[name], op: 'add' }));
const own = (permvalue: number, more: { permskip?: boolean; permsid?: string; who?: WhatIfWho } = {}): WhatIfChange =>
  ({ kind: 'client-perm', who: more.who ?? 'actor', permsid: more.permsid ?? 'i_client_poke_power', value: { permvalue, permskip: more.permskip } });
const inChannel = (permvalue: number, cid = at.target): WhatIfChange => ({ kind: 'channel-perm', cid, permsid: 'i_client_poke_power', value: { permvalue } });
const channelGroup = (permvalue: number): WhatIfChange[] => [
  { kind: 'channel-group-member', who: 'actor', cid: at.target, cgid: operator }, { kind: 'channel-group-perm', cgid: operator, permsid: 'i_client_poke_power', value: { permvalue } }];
const single = (permvalue: number, cid = at.target): WhatIfChange => ({ kind: 'channel-client-perm', who: 'actor', cid, permsid: 'i_client_poke_power', value: { permvalue } });

type Expected = 'allowed' | 'denied';
/** The target needs 40 for everything. `extra` is read late: the ids are known only once the server is set up. */
const CASES: Array<[name: string, expected: Expected, changes: () => WhatIfChange[], action?: PermissionAction, extra?: () => Record<string, number>]> = [
  ['nothing set counts as 0', 'denied', () => []],
  ['several groups: the highest value wins', 'allowed', () => member('low', 'high')],
  ['a negated group beats a higher one', 'denied', () => member('high', 'negated')],
  ['two negated groups: the lowest wins', 'denied', () => member('negated', 'negatedHigh')],
  ['a negated group alone counts like any other', 'allowed', () => member('low', 'negatedHigh')],
  ["the client's own value beats the groups, upwards", 'allowed', () => [...member('low'), own(50)]],
  ["the client's own value beats the groups, downwards", 'denied', () => [...member('high'), own(10)]],
  ["the target's channel beats the groups", 'denied', () => [...member('high'), inChannel(10)]],
  ['skip on the group keeps the channel out', 'allowed', () => [...member('highSkip'), inChannel(10)]],
  ['skip on a group that does not decide the value', 'denied', () => [...member('high', 'lowSkip'), inChannel(10)]],
  ['of two groups with the same value the lower id counts, here with skip', 'allowed', () => [...member('high', 'highSkip'), inChannel(10)]],
  ['of two groups with the same value the lower id counts, here without skip', 'denied', () => [...member('highSkipLast', 'high'), inChannel(10)]],
  ['the same when the group with the lower id gets the value only now', 'allowed',
    () => [...member('high', 'blank'), { kind: 'group-perm', sgid: groups.blank, permsid: 'i_client_poke_power', value: { permvalue: 50, permskip: true } }, inChannel(10)]],
  ["skip on the group ends with the client's own value", 'denied', () => [...member('highSkip'), own(50), inChannel(10)]],
  ["skip on the client's own value keeps the channel group out", 'allowed', () => [own(50, { permskip: true }), ...channelGroup(10)]],
  ['the channel group beats the channel', 'allowed', () => [inChannel(10), ...channelGroup(50)]],
  ['the client in that one channel beats everything, skip too', 'denied', () => [...member('highSkip'), single(10)]],
  ["a value in the actor's own channel does not count in the target's", 'denied', () => [inChannel(50, at.actor), single(50, at.actor)]],
  ['-1 as power', 'denied', () => [own(-1)]],
  ['-1 as needed power', 'allowed', () => [own(-1, { who: 'target', permsid: 'i_client_needed_poke_power' })]],
  ['private message, refused', 'denied', () => [own(39, { permsid: 'i_client_private_textmessage_power' })], 'message-private'],
  ['private message, allowed at the same value', 'allowed', () => [own(40, { permsid: 'i_client_private_textmessage_power' })], 'message-private'],
  ['kick from the channel', 'allowed', () => [own(40, { permsid: 'i_client_kick_from_channel_power' })], 'kick-channel'],
  ['move needs the power in the destination too', 'denied', () => [{ kind: 'channel-perm', cid: at.target, permsid: 'i_client_move_power', value: { permvalue: 40 } }], 'move', () => ({ destination: at.elsewhere })],
  ['move', 'allowed', () => [own(40, { permsid: 'i_client_move_power' })], 'move', () => ({ destination: at.elsewhere })],
  ['add to a group: the power over the client is missing', 'denied', () => [own(40, { permsid: 'i_group_member_add_power' })], 'group-add', () => ({ sgid: groups.low })],
  ['add to a group', 'allowed', () => [own(40, { permsid: 'i_group_member_add_power' }), own(40, { permsid: 'i_client_permission_modify_power' })], 'group-add', () => ({ sgid: groups.low })],
  ['take out of a group: its own needed power', 'denied', () => [own(39, { permsid: 'i_group_member_remove_power' }), own(40, { permsid: 'i_client_permission_modify_power' })], 'group-remove', () => ({ sgid: groups.guarded })],
  ['ban longer than allowed', 'denied', () => [own(40, { permsid: 'i_client_ban_power' }), own(60, { permsid: 'i_client_ban_max_bantime' })], 'ban', () => ({ duration: 61 })],
  ['kick from the server, refused', 'denied', () => [own(39, { permsid: 'i_client_kick_from_server_power' })], 'kick-server'],
  ['kick from the server', 'allowed', () => [own(40, { permsid: 'i_client_kick_from_server_power' })], 'kick-server'],
];

for (const [name, expected, changesOf, action = 'poke', extra] of CASES) {
  test(`${action}: ${name}`, () => withBotRoutes(async ({ send: request }) => {
    const changes = changesOf();
    const ask = { action, actor: users.actor.cldbid, target: users.target.cldbid, ...extra?.() };
    const explain = async () => { const r = await request('GET', `/explain?${new URLSearchParams(Object.entries(ask).map(([k, v]): [string, string] => [k, String(v)]))}`); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
    let predicted = await explain();
    if (changes.length) {
      const r = await request('POST', '/explain-whatif', { ...ask, changes });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      predicted = r.body.after;
    }
    const made: typeof changes = [];
    let added = false;
    try {
      for (const c of changes) { await make(c); made.push(c); }
      assert.deepEqual(seen(await explain()), seen(predicted), 'the values after the change are the ones it foretold');
      const answer = await send(action, extra?.() ?? {});
      added = action === 'group-add' && answer.id === 0;
      assert.ok(answer.id === 0 || answer.id === NO_RIGHT, `TeamSpeak answered ${answer.id}`);
      assert.deepEqual([answer.id === 0 ? 'allowed' : 'denied', predicted.verdict], [expected, expected], 'TeamSpeak, and the manager');
      if (answer.id === NO_RIGHT) {
        const failed = permNames.get(answer.failedPermid!);
        assert.ok(failed, `TeamSpeak names no permission: ${JSON.stringify(answer)}`);
        assert.ok(predicted.checks.some((c: any) => !c.ok && [c.have.permission, c.need?.permission].includes(failed)), `TeamSpeak names ${failed}`);
      }
    } finally {
      for (const c of made.reverse()) await make(c, true);
      if (added) await q('servergroupdelclient', { sgid: extra!().sgid, cldbid: users.target.cldbid });
      if (action === 'kick-channel' || action === 'move') await backInPlace();
    }
  }, undefined, { path: 'servers/:configId/vs/:sid/permissions', router: permissionRoutes, locals: { connectionPool: { getClient: () => ts } } }));
}
