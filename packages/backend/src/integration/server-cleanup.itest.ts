// The clean-up (#714) through the real backend: nothing goes without the typed name and the list that was shown, exactly
// that list goes, the manager keeps its own rights, and the backup taken before brings groups and channels back.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerCleanupResult } from '@ts6/common';
import { WebQueryClient } from '../ts-client/webquery-client.js';
import { planCleanup } from '../utils/server-cleanup.js';
import { fakePrisma } from '../utils/snapshot-restore.test-helpers.js';
import { compareSnapshots, readSnapshot } from '../utils/ts-snapshot.js';
import { message, onWebhook, startBackend } from './backend.js';
import { connectUser, raiseFloodLimits, SID, testServer, ts } from './live-server.js';

const q = (command: string, params: Record<string, unknown> = {}): Promise<any[]> => ts.execute(SID, command, params);
const channel = async (name: string, params: object = {}) => Number((await q('channelcreate', { channel_name: name, channel_flag_permanent: 1, ...params }))[0].cid);
const raw = async () => (await q('serversnapshotcreate'))[0];
/** Ids of every group and channel, with the number of permissions of each. */
const state = async () => {
  const snap = readSnapshot(await raw());
  return Object.fromEntries((['serverGroups', 'channelGroups', 'channels'] as const).map((k) => [k, Object.fromEntries([...snap[k]].map(([id, o]) => [id, o.perms.size]))])) as Record<'serverGroups' | 'channelGroups' | 'channels', Record<string, number>>;
};

let backend: Awaited<ReturnType<typeof startBackend>>;
let user: Awaited<ReturnType<typeof connectUser>>;
let first: any;
let url: string;
let server: number;
before(async () => {
  await raiseFloodLimits();
  first = await raw();
  user = await connectUser('Cleanup user');
  backend = await startBackend();
  server = await backend.addServer('cleanup', testServer(1).webqueryPort);
  url = `/servers/${server}/virtual-servers/${SID}`;
});
after(async () => {
  await user?.close(); await backend?.close();
  if (first) await ts.executeJsonBody(SID, 'serversnapshotdeploy', { version: first.version, data: first.data });
  ts.destroy();
});

const cleanup = (body: object): Promise<ServerCleanupResult> => backend.api('POST', `${url}/cleanup`, body);

test('clears a virtual server: exactly what was listed, never the rights of the manager, and the backup brings it back', async () => {
  const sgid = Number((await q('servergroupadd', { name: 'CU Judges' }))[0].sgid);
  await q('servergroupaddperm', { sgid, permsid: 'i_client_talk_power', permvalue: 60, permnegated: 0, permskip: 0 });
  const cgid = Number((await q('channelgroupadd', { name: 'CU Hosts' }))[0].cgid);
  const top = await channel('CU Area');
  const room = await channel('CU Room', { cpid: top });
  await q('channeladdperm', { cid: room, permsid: 'i_channel_needed_join_power', permvalue: 5 });
  await q('clientmove', { clid: user.clid, cid: room });
  const [{ cid: standing }] = (await q('channellist', { '-flags': '' })).filter((c) => c.channel_flag_default === '1');
  await q('channeladdperm', { cid: standing, permsid: 'i_channel_needed_join_power', permvalue: 1 });
  const flow = await backend.addFlow('CU Flow', server, [onWebhook('cu'), message(user.clid, 'x'), { type: 'action_groupAdd', label: 'Give', config: { groupId: String(sgid), clientDbId: '1' } }]);
  const { id: bot } = await backend.api('POST', '/music-bots', { name: 'CU Bot', nickname: 'CU Bot', serverConfigId: server, voicePort: testServer(1).voicePort });
  const queryGroups = (await q('servergrouplist')).filter((g) => g.type !== '1').map((g) => g.sgid);

  const scopes = ['channels', 'serverGroups', 'channelGroups', 'permissions'];
  const was = await state();
  const list = await cleanup({ scopes, dryRun: true });
  const run = { scopes, hash: list.hash, confirmName: list.serverName };
  // Neither without the name, nor with another list, nor with nothing chosen.
  for (const [body, why] of [[{ ...run, confirmName: undefined }, /CONFIRM_NAME/], [{ ...run, confirmName: 'x' }, /CONFIRM_NAME/], [{ ...run, hash: undefined }, /CLEANUP_CHANGED/],
    [{ ...run, scopes: ['channels'] }, /CLEANUP_CHANGED/], [{ ...run, scopes: [] }, /scopes/], [{ ...run, scopes: ['clients'] }, /scopes/]] as const) await assert.rejects(cleanup(body), why);
  assert.deepEqual(await state(), was);
  assert.equal(list.items.find((i) => i.id === room && i.kind === 'channel')?.clients, 1);
  assert.deepEqual(list.references.map((r) => [r.where, r.name]), [['flow', 'CU Judges']]);

  const done = await cleanup(run);
  assert.deepEqual(done.items.filter((i) => i.status !== 'done'), []);
  assert.deepEqual(done.items.map(({ status: _s, ...i }) => i), list.items.map(({ status: _s, ...i }) => i));
  const now = await state();
  for (const [key, kind] of [['serverGroups', 'serverGroup'], ['channelGroups', 'channelGroup'], ['channels', 'channel']] as const) {
    const gone = Object.keys(was[key]).filter((id) => !(id in now[key])).map(Number);
    assert.deepEqual(gone, list.items.filter((i) => i.kind === kind && i.action === 'delete').map((i) => i.id).sort((a, b) => a - b), `${key}: what is gone is what was listed`);
    assert.deepEqual(Object.keys(now[key]).filter((id) => now[key][id] > 0), [], `${key}: what stays has no permissions`);
    assert.ok(Object.keys(now[key]).length >= 1);
  }
  assert.deepEqual((await q('servergrouplist')).filter((g) => g.type !== '1').map((g) => g.sgid), queryGroups);
  assert.equal((await q('clientinfo', { clid: user.clid }))[0].cid, standing, 'the user is still there, in the default channel');
  assert.equal((await backend.api('GET', '/music-bots')).length, 1, 'music bots only when ticked');
  assert.equal(backend.rows('SELECT * FROM BotFlow WHERE id = ?', flow).length, 1);
  assert.deepEqual((await cleanup({ scopes, dryRun: true })).items, []);

  const bots = await cleanup({ scopes: ['musicBots'], dryRun: true });
  assert.deepEqual(bots.items.map((i) => [i.kind, i.id]), [['musicBot', bot]]);
  await cleanup({ scopes: ['musicBots'], hash: bots.hash, confirmName: bots.serverName });
  assert.deepEqual(await backend.api('GET', '/music-bots'), []);

  const choices = (kind: string) => list.items.filter((i) => i.kind === kind && i.action === 'delete').map((i) => ({ kind, id: i.id }));
  const source = { type: 'backup', kind: 'before-bulk', name: done.backup };
  const back = await backend.api('POST', `${url}/snapshot/restore`, { source, skipBackup: true, groups: [...choices('serverGroup'), ...choices('channelGroup')], channels: choices('channel') });
  assert.deepEqual(back.outcomes.filter((o: any) => o.status !== 'created'), []);
  // Nobody asked for the groups' members to come back, so only the objects themselves count.
  const { objects } = compareSnapshots(readSnapshot(first), readSnapshot(await raw()), true);
  const missing = objects.filter((o) => o.status === 'removed').map((o) => o.name);
  assert.deepEqual(missing, [], 'nothing that was there at first is missing');
});

test('a group from which the login of the manager has its rights stays as it is', async () => {
  const admins = (await q('servergrouplist')).find((g) => g.name === 'Server Admin' && g.type === '1')!;
  await q('servergroupaddclient', { sgid: admins.sgid, cldbid: user.cldbid });
  const [{ apikey }] = await q('apikeyadd', { scope: 'manage', lifetime: 0, cldbid: user.cldbid });
  const client = new WebQueryClient('127.0.0.1', testServer(1).webqueryPort, apikey);
  try {
    const plan = await planCleanup({ client, prisma: fakePrisma(), configId: server, sid: SID, live: async () => readSnapshot(await raw()), removeBot: async () => {} }, ['serverGroups', 'permissions']);
    assert.deepEqual(plan.kept.filter((k) => k.reason === 'query-login').map((k) => k.name), ['Server Admin']);
    assert.ok(!plan.items.some((i) => i.id === Number(admins.sgid) && i.kind === 'serverGroup'));
  } finally { client.destroy(); }
});

test('the check of a deploy that clears the server first says what then happens', async () => {
  const names = (outcomes: any[], status: string) => outcomes.filter((o) => o.status === status).map((o) => `${o.kind} ${o.name}`).sort((a, b) => a.localeCompare(b));
  const sgid = Number((await q('servergroupadd', { name: 'CF Judges' }))[0].sgid);
  const cid = await channel('CF Area');
  await channel('CF Room', { cpid: cid });
  const at = { serverConfigId: server, virtualServerId: SID };
  await backend.api('POST', '/user-templates/server-groups', { ...at, ids: [sgid] });
  await backend.api('POST', '/user-templates/channels', { ...at, ids: [cid] });
  const source = { entryIds: backend.rows('SELECT id FROM UserTemplate').map((r) => r.id), skipBackup: true };
  const scopes = ['channels', 'serverGroups'];
  const apply = (body: object) => backend.api('POST', `${url}/template/apply`, { ...source, ...body });

  assert.deepEqual(names((await apply({ dryRun: true })).outcomes, 'ready'), [], 'without clearing it is all there');
  const preview = names((await apply({ dryRun: true, afterCleanup: scopes })).outcomes, 'ready');
  assert.deepEqual(preview, ['channel CF Area', 'channel CF Room', 'serverGroup CF Judges']);
  const list = await cleanup({ scopes, dryRun: true });
  await cleanup({ scopes, hash: list.hash, confirmName: list.serverName });
  assert.deepEqual(names((await apply({})).outcomes, 'created'), preview);
  const left = (await q('channellist')).map((c) => c.channel_name).filter((name) => name.startsWith('CF'));
  assert.deepEqual(left, ['CF Area', 'CF Room'], 'each of them once');
});
