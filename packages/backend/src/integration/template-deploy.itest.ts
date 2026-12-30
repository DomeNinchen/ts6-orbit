// Deploys (#714) through the real backend: what comes out on an empty server is what was saved, the preview's changes stay in
// that deploy, and "add" leaves alone what is there.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { PackageComposition, ServerTemplateApplyResult } from '@ts6/common';
import { compareSnapshots, readSnapshot, type ParsedSnapshot } from '../utils/ts-snapshot.js';
import { startBackend } from './backend.js';
import { raiseFloodLimits, SID, testServer, ts } from './live-server.js';

const q = (command: string, params: Record<string, unknown> = {}): Promise<any[]> => ts.execute(SID, command, params);
const channel = async (name: string, params: object = {}) => Number((await q('channelcreate', { channel_name: name, channel_flag_permanent: 1, ...params }))[0].cid);
const raw = async () => (await q('serversnapshotcreate'))[0];
const now = async () => readSnapshot(await raw());
const reset = (file: any) => ts.executeJsonBody(SID, 'serversnapshotdeploy', { version: file.version, data: file.data });
const differences = (a: ParsedSnapshot, b: ParsedSnapshot) => compareSnapshots(a, b, true).objects;
const perms = (snap: ParsedSnapshot, name: string) => { const group = [...snap.serverGroups.values()].find((g) => g.name === name); return group && Object.fromEntries(group.perms); };
const channelNames = (snap: ParsedSnapshot) => [...snap.channels.values()].map((c) => c.fields.channel_name);

let backend: Awaited<ReturnType<typeof startBackend>>;
let empty: any;
let filled: any;
let apply: string;
let server: number;
let library: number[];
let judges: number;
let pack: number;

const deploy = (body: object): Promise<ServerTemplateApplyResult> => backend.api('POST', apply, body);
const problems = (r: ServerTemplateApplyResult) => [...r.outcomes.filter((o) => o.status !== 'created' || o.permFailures?.length), ...(r.stopped ? [r.stopped] : [])];

before(async () => {
  await raiseFloodLimits();
  backend = await startBackend();
  server = await backend.addServer('deploy', testServer(1).webqueryPort);
  apply = `/servers/${server}/virtual-servers/${SID}/template/apply`;
  empty = await raw();

  const sgid = Number((await q('servergroupadd', { name: 'TD Judges' }))[0].sgid);
  await q('servergroupaddperm', { sgid, permsid: 'i_client_talk_power', permvalue: 60, permnegated: 0, permskip: 1 });
  await q('servergroupaddperm', { sgid, permsid: 'i_client_needed_move_power', permvalue: -1, permnegated: 1, permskip: 0 });
  const cgid = Number((await q('channelgroupadd', { name: 'TD Hosts' }))[0].cgid);
  await q('channelgroupaddperm', { cgid, permsid: 'i_client_talk_power', permvalue: 70 });
  const area = await channel('TD Area', { channel_topic: 'Umlauts äöü | pipe', channel_description: 'line one\nline two' });
  const one = await channel('TD Room 1', { cpid: area, channel_maxclients: 7, channel_flag_maxclients_unlimited: 0 });
  await channel('TD Room 2', { cpid: area, channel_order: one });
  await q('channeladdperm', { cid: one, permsid: 'i_channel_needed_join_power', permvalue: 5 });
  const at = { serverConfigId: server, virtualServerId: SID };
  for (const [path, id] of [['server-groups', sgid], ['channel-groups', cgid], ['channels', area]] as const) await backend.api('POST', `/user-templates/${path}`, { ...at, ids: [id] });
  filled = await raw();

  const rows = backend.rows('SELECT id, kind FROM UserTemplate');
  library = rows.map((r) => r.id);
  judges = rows.find((r) => r.kind === 'serverGroup').id;
  pack = (await backend.api('POST', '/user-templates/packages', { name: 'TD Package', entryIds: library })).id;
});
beforeEach(() => reset(empty));
after(async () => { if (empty) await reset(empty); await backend?.close(); ts.destroy(); });

test('a package on an empty server gives the server it was saved from', async () => {
  const before = await now();
  assert.ok(differences(readSnapshot(filled), before).length >= 5, 'without the deploy it is another one');
  const preview = await deploy({ packageId: pack, dryRun: true, skipBackup: true });
  assert.equal(preview.outcomes.length, 5);
  assert.deepEqual(differences(before, await now()), [], 'a preview changes nothing');
  assert.deepEqual(problems(await deploy({ packageId: pack })), []);
  assert.deepEqual(differences(readSnapshot(filled), await now()), []);
});

test('several of one, renamed and put elsewhere in the preview: for this deploy only', async () => {
  const stored = backend.rows('SELECT * FROM UserTemplate');
  const source = { entryIds: library };
  const { file, hash }: PackageComposition = await backend.api('POST', '/user-templates/packages/compose', source);
  const [group] = file.serverGroups;
  const [area, first, second] = file.channels;
  const layout = {
    channels: [{ ref: area.ref, parent: 0 }, { ref: second.ref, parent: area.ref }, { ref: first.ref, parent: 0 }],
    changes: { serverGroups: { [group.ref]: { name: 'TD Referees', count: 3 } }, channels: { [area.ref]: { count: 2 } } },
  };
  await assert.rejects(deploy({ ...source, layout, hash: 'another' }), /PACKAGE_CHANGED/);
  assert.deepEqual(problems(await deploy({ ...source, layout, hash })), []);

  const after = await now();
  const referees = [...after.serverGroups].filter(([, g]) => g.name.startsWith('TD Referees'));
  assert.deepEqual(referees.map(([, g]) => g.name).sort((a, b) => a.localeCompare(b)), ['TD Referees', 'TD Referees 2', 'TD Referees 3']);
  assert.equal(new Set(referees.map(([id]) => id)).size, 3);
  for (const [, g] of referees) assert.deepEqual(Object.fromEntries(g.perms), perms(readSnapshot(filled), 'TD Judges'));
  const tree = [...after.channels.values()].map((c) => `${after.channels.get(c.pid)?.fields.channel_name ?? ''}/${c.fields.channel_name}`).filter((path) => path.includes('TD'));
  assert.deepEqual(tree.sort((a, b) => a.localeCompare(b)), ['/TD Area', '/TD Area 2', '/TD Room 1', 'TD Area 2/TD Room 2', 'TD Area/TD Room 2']);
  assert.deepEqual(backend.rows('SELECT * FROM UserTemplate'), stored, 'neither the library nor the package has changed');
});

test('"add" leaves what is there alone, "full" sets what has the same name', async () => {
  const sgid = Number((await q('servergroupadd', { name: 'TD Judges' }))[0].sgid);
  await q('servergroupaddperm', { sgid, permsid: 'i_client_poke_power', permvalue: 11, permnegated: 0, permskip: 0 });
  await channel('Lounge', { channel_topic: 'stays' });
  const before = await now();

  assert.deepEqual(problems(await deploy({ packageId: pack, mode: 'add' })).filter((o) => typeof o === 'string' || o.name !== 'TD Judges'), []);
  const added = await now();
  const touched = differences(before, added).filter((o) => o.status !== 'added');
  assert.deepEqual(touched, []);
  assert.deepEqual(channelNames(added).filter((n) => n.startsWith('TD')).length, 3);

  await deploy({ entryIds: [judges], mode: 'full' });
  const full = await now();
  assert.deepEqual(perms(full, 'TD Judges'), perms(readSnapshot(filled), 'TD Judges'));
  assert.deepEqual([...full.serverGroups].find(([, g]) => g.name === 'TD Judges')![0], sgid, 'the same group, not a new one');
  assert.deepEqual(channelNames(full), channelNames(added), 'nothing else goes or comes');
});
