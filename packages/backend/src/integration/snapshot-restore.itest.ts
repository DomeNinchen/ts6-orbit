// Deleted groups and channels come back from a snapshot through the real route, and a second snapshot has to
// say the same as the first one: by name, since everything that was brought back has a new id.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { virtualServerRoutes } from '../routes/virtual-servers.routes.js';
import { withBotRoutes } from '../routes/bot-routes.test-helpers.js';
import { compareSnapshots, readSnapshot } from '../utils/ts-snapshot.js';
import { connectUser, raiseFloodLimits, SID, ts } from './live-server.js';

const snapshot = async () => { const answer = await ts.execute(SID, 'serversnapshotcreate'); return Array.isArray(answer) ? answer[0] : answer; };
const q = (command: string, params: Record<string, unknown> = {}) => ts.execute(SID, command, params);
const created = async (command: string, id: string, params: Record<string, unknown>) => Number((await q(command, params))[0][id]);
const channel = (params: Record<string, unknown>) => created('channelcreate', 'cid', { channel_flag_permanent: 1, ...params });
/** TeamSpeak keeps who holds a channel group, and puts it into a snapshot, only for a group with b_group_is_permanent. */
const channelGroup = async (name: string) => {
  const cgid = await created('channelgroupadd', 'cgid', { name });
  await q('channelgroupaddperm', { cgid, permsid: 'b_group_is_permanent', permvalue: 1 });
  return cgid;
};
/** One of the channel groups that every server has. */
const operatorGroup = async () => Number((await q('channelgrouplist')).find((g: any) => g.type === '1' && g.name === 'Operator').cgid);

const restoring = (body: (restore: (request: object) => Promise<any>) => Promise<void>) => withBotRoutes(
  ({ send }) => body(async (request) => {
    const answer = await send('POST', `/${SID}/snapshot/restore`, { skipBackup: true, ...request });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  }),
  undefined,
  { path: 'servers/:configId/virtual-servers', router: virtualServerRoutes, locals: { connectionPool: { getClient: () => ts } } },
);

let anna: Awaited<ReturnType<typeof connectUser>>;
let ben: Awaited<ReturnType<typeof connectUser>>;
before(async () => {
  await raiseFloodLimits();
  anna = await connectUser('Anna');
  ben = await connectUser('Ben');
});
after(async () => { await anna?.close(); await ben?.close(); ts.destroy(); });

test('groups and channels that were deleted are the same again after a restore', async () => {
  const operator = await operatorGroup();
  const sgid = await created('servergroupadd', 'sgid', { name: 'IT Crew' });
  await q('servergroupaddperm', { sgid, permsid: 'i_client_poke_power', permvalue: 30, permnegated: 1, permskip: 1 });
  await q('servergroupaddperm', { sgid, permsid: 'i_client_needed_move_power', permvalue: -1, permnegated: 0, permskip: 0 });
  for (const who of [anna, ben]) await q('servergroupaddclient', { sgid, cldbid: who.cldbid });
  const cgid = await channelGroup('IT Hosts');
  await q('channelgroupaddperm', { cgid, permsid: 'i_client_talk_power', permvalue: 60 });

  const top = await channel({ channel_name: 'IT top' });
  const lost = await channel({ channel_name: 'IT lost', channel_order: top, channel_topic: 'Umlauts äöü | pipe', channel_description: 'line one\nline two', channel_password: 'before',
    channel_codec_quality: 9, channel_maxclients: 7, channel_flag_maxclients_unlimited: 0, channel_storage_quota: 25 });
  await channel({ channel_name: 'IT bottom', channel_order: lost });
  const child = await channel({ channel_name: 'IT child', cpid: lost });
  const second = await channel({ channel_name: 'IT second child', cpid: lost, channel_order: child });
  await q('channeladdperm', { cid: child, permsid: 'i_client_needed_talk_power', permvalue: 55 });
  await q('setclientchannelgroup', { cid: lost, cgid: operator, cldbid: anna.cldbid });
  await q('setclientchannelgroup', { cid: child, cgid, cldbid: anna.cldbid });
  await q('setclientchannelgroup', { cid: top, cgid, cldbid: ben.cldbid });
  await q('channelclientaddperm', { cid: child, cldbid: anna.cldbid, permsid: 'i_client_poke_power', permvalue: 12 });
  await q('channelclientaddperm', { cid: child, cldbid: ben.cldbid, permsid: 'i_channel_modify_power', permvalue: 34 });

  const file = await snapshot();
  const was = readSnapshot(file);
  const differences = async () => { const { objects, channelGroupMembersOnlyIn } = compareSnapshots(was, readSnapshot(await snapshot()), true); return { objects, channelGroupMembersOnlyIn }; };
  await q('servergroupdel', { sgid, force: 1 });
  await q('channelgroupdel', { cgid, force: 1 });
  await q('channeldelete', { cid: lost, force: 1 });
  assert.ok((await differences()).objects.length >= 4, 'the deletion shows in the comparison');

  await restoring(async (restore) => {
    const request = {
      source: { type: 'file', snapshot: file },
      groups: [{ kind: 'serverGroup', id: sgid }, { kind: 'channelGroup', id: cgid }],
      channels: [{ id: lost, password: 'after' }, { id: child }, { id: second }],
    };
    const preview = await restore({ ...request, dryRun: true });
    assert.deepEqual(preview.outcomes.map((o: any) => [o.name, o.status, (o.members ?? o.clients)?.inSnapshot]),
      [['IT Crew', 'ready', 2], ['IT Hosts', 'ready', 1], ['IT lost', 'ready', 1], ['IT child', 'ready', 2], ['IT second child', 'ready', undefined]]);

    const { outcomes } = await restore({ ...request, members: true });
    assert.deepEqual(outcomes.map((o: any) => [o.name, o.status, o.permFailures, o.members ?? o.clients]), [
      ['IT Crew', 'created', undefined, { inSnapshot: 2, added: 2, missing: 0, failed: 0 }],
      ['IT Hosts', 'created', undefined, { inSnapshot: 1, added: 1, missing: 0, failed: 0, kept: 0 }],
      ['IT lost', 'created', undefined, { inSnapshot: 1, restored: 1, missing: 0 }],
      ['IT child', 'created', undefined, { inSnapshot: 2, restored: 2, missing: 0 }],
      ['IT second child', 'created', undefined, undefined],
    ]);
    assert.deepEqual(await differences(), { objects: [], channelGroupMembersOnlyIn: undefined });
  });
});

test('what a client got since stays, one that is gone is counted as such, one that came back is found again', async () => {
  const operator = await operatorGroup();
  const cgid = await channelGroup('IT Guests');
  const stays = await channel({ channel_name: 'IT stays' });
  const goes = await channel({ channel_name: 'IT goes' });
  const guest = await connectUser('Guest who leaves');
  const back = await connectUser('Guest who returns');
  for (const cid of [stays, goes]) for (const who of [anna, guest, back]) await q('setclientchannelgroup', { cid, cgid, cldbid: who.cldbid });
  const file = await snapshot();
  await q('channelgroupdel', { cgid, force: 1 });
  await q('channeldelete', { cid: goes, force: 1 });
  await q('setclientchannelgroup', { cid: stays, cgid: operator, cldbid: anna.cldbid });
  for (const who of [guest, back]) { await who.close(); await q('clientdbdelete', { cldbid: who.cldbid }); }
  const again = await connectUser('Guest who returns', back.identity);
  assert.notEqual(again.cldbid, back.cldbid, 'a new database id');

  await restoring(async (restore) => {
    const request = { source: { type: 'file', snapshot: file }, members: true };
    // The channel alone: its channel group is not on the server, and the result says so.
    const [alone] = (await restore({ ...request, channels: [{ id: goes }] })).outcomes;
    assert.deepEqual([alone.status, alone.clients.inSnapshot, alone.clients.restored], ['created', 3, 0]);
    assert.deepEqual(new Map(alone.clients.failures.map((f: any) => [f.perm, f.reason])), new Map([[`Anna (#${anna.cldbid}): IT Guests`, 'group-missing'], [`Guest who returns (#${back.cldbid}): IT Guests`, 'group-missing']]));
    // The group after it: also in the channel that came back under another id.
    const [group] = (await restore({ ...request, groups: [{ kind: 'channelGroup', id: cgid }] })).outcomes;
    assert.deepEqual([group.status, group.members], ['created', { inSnapshot: 6, added: 3, missing: 2, failed: 0, kept: 1 }]);
    assert.equal((await q('channelgroupclientlist', { cldbid: again.cldbid, cgid: group.newId })).length, 2);
    const held = await q('channelgroupclientlist', { cldbid: anna.cldbid });
    assert.deepEqual(new Map(held.filter((h: any) => [stays, alone.newId].includes(Number(h.cid))).map((h: any) => [Number(h.cid), Number(h.cgid)])),
      new Map([[stays, operator], [alone.newId, group.newId]]));
  });
  await again.close();
});
