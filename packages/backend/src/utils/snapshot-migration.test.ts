// The migration assistant against a stand-in for the target server; its answers as measured on
// 6.0.0-beta15 (2562 = no such permission, 1541 = too many, 2568 = missing right). The live run is in the PR.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { SnapshotRestoreOutcome } from '@ts6/common';
import { readSnapshot, type ParsedSnapshot } from './ts-snapshot.js';
import { checkMigration, migrate, undecidedPasswords } from './snapshot-migration.js';
import { fakePrisma, listCommand, serverAnswer } from './snapshot-restore.test-helpers.js';

const fixture = readSnapshot(JSON.parse(fs.readFileSync(new URL('./__fixtures__/snapshots/a.json', import.meta.url), 'utf8')));
const perm = (value: number) => ({ value, negated: false, skip: false });
const channel = (id: number, pid: number, name: string, fields: Record<string, string> = {}, perms = new Map<string, ReturnType<typeof perm>>()) =>
  ({ id, pid, order: 0, fields: { channel_name: name, channel_flag_permanent: '1', channel_codec: '4', channel_codec_quality: '6', ...fields }, perms });
const snap: ParsedSnapshot = {
  ...fixture,
  serverGroups: new Map([[6, { id: 6, name: 'Server Admin', perms: new Map([['i_group_modify_power', perm(75)]]) }], [9, { id: 9, name: 'Moderators', perms: new Map([['i_icon_id', perm(4711)], ['i_client_talk_power', perm(500)]]) }]]),
  channelGroups: new Map([[5, { id: 5, name: 'Operator', perms: new Map([['i_channel_needed_modify_power', perm(80)]]) }]]),
  channels: new Map([
    [1, channel(1, 0, 'Lobby')],
    [2, channel(2, 1, 'Team', { channel_flag_password: '1' })],
    [3, channel(3, 0, 'Staff', { channel_topic: 'x', channel_flag_default: '1' }, new Map([['i_icon_id', perm(4711)]]))],
  ]),
  serverGroupMembers: new Map([[9, [2, 3]]]),
  channelGroupMembers: new Map([[1, new Map([[2, 5]])]]),
  clientPerms: new Map([[2, new Map()]]),
  channelClientPerms: new Map([[1, new Map([[3, new Map()]])]]),
};

class Target {
  created: Array<[string, Record<string, any>]> = [];
  groups = { server: new Map([[40, 'Server Admin']]), channel: new Map<number, string>() };
  channels = new Map([[70, { pid: 0, name: 'Lobby' }]]);
  nextId = 100;
  rights: Record<string, number | null> = {};
  constructor(public uid: string) {}
  async execute(_sid: number, command: string, p: Record<string, any> = {}): Promise<any> {
    const server = serverAnswer(command, this.uid);
    if (server) return server;
    const kind = command.startsWith('server') ? 'server' as const : 'channel' as const;
    switch (command) {
      case 'servergrouplist': case 'channelgrouplist': return [...this.groups[kind]].map(([id, name]) => ({ [kind === 'server' ? 'sgid' : 'cgid']: String(id), name, type: '1' }));
      case 'channellist': return [...this.channels].map(([cid, c]) => ({ cid: String(cid), pid: String(c.pid), channel_name: c.name }));
      case 'whoami': return [{ client_id: '1', client_channel_id: '70' }];
      case 'servergroupadd': case 'channelgroupadd': this.created.push([command, p]); this.groups[kind].set(++this.nextId, p.name); return [{ [kind === 'server' ? 'sgid' : 'cgid']: String(this.nextId) }];
      case 'channelcreate': this.created.push([command, p]); this.channels.set(++this.nextId, { pid: p.cpid, name: p.channel_name }); return [{ cid: String(this.nextId) }];
      default: return [];
    }
  }
  async executeJsonBody(sid: number, command: string, body: Record<string, any>): Promise<any> {
    if (Array.isArray(body)) return listCommand((s, c, row) => this.execute(s, c, row))(sid, command, body);
    const { permsid } = body;
    const refuse = (code: number) => Object.assign(new Error('refused'), { code });
    if (this.rights.b_client_permissionoverview_own === 0) throw refuse(2568);
    if (permsid.length > 10) throw refuse(1541);
    if (permsid.some((p: string) => this.rights[p] === null)) throw refuse(2562);
    return permsid.map((p: string) => ({ permsid: p, permvalue: String(this.rights[p] ?? (p === 'b_permission_modify_power_ignore' ? 1 : 100)) }));
  }
}
const brief = (o: SnapshotRestoreOutcome) => [o.kind, o.name, o.status, o.reason].filter(Boolean).join(' ');

describe('migrate', () => {
  it('creates only what is missing, by name, also on a copy of the source, and does nothing twice', async () => {
    const target = new Target(snap.uid); // set up from the source's snapshot, so it has the same unique id
    target.channels.set(3, { pid: 0, name: 'Somebody else' }); // its id 3 is not the source's id 3
    const db = fakePrisma();
    const outcomes = await migrate(target, db, 1, 1, snap, { channels: [{ id: 2, noPassword: true }] }, { username: 'admin' });
    assert.deepEqual(outcomes.map(brief), [
      'serverGroup Server Admin skipped name-taken', 'serverGroup Moderators created', 'channelGroup Operator created',
      'channel Lobby skipped name-taken', 'channel Staff created', 'channel Team created',
    ]);
    const team = target.created.find(([, p]) => p.channel_name === 'Team')![1];
    assert.deepEqual([team.cpid, team.channel_password], [70, undefined], 'under the same-named channel that was there');
    const rows = await db.restoredId.findMany();
    assert.deepEqual([rows.length, new Set(rows.map((r: any) => r.sourceUid)).size, rows[0].sourceUid, rows[0].sourceName], [4, 1, `copy:${snap.uid}`, snap.server.virtualserver_name]);
    const before = target.created.length;
    assert.ok((await migrate(target, db, 1, 1, snap, {}, {})).every((o) => o.status === 'skipped'));
    assert.equal(target.created.length, before);
  });

  it('a channel that had a password needs a decision, also one that only a new name brings along', async () => {
    const target = new Target('another');
    const run = (channels: Parameters<typeof migrate>[5]['channels']) => migrate(target, fakePrisma(), 1, 1, snap, { channels }, { dryRun: true });
    assert.deepEqual(undecidedPasswords(await run([])).map((o) => o.name), ['Team']);
    for (const choice of [{ id: 2, password: 'new' }, { id: 2, noPassword: true }]) assert.deepEqual(undecidedPasswords(await run([choice]), [choice]), []);
    target.channels.set(71, { pid: 70, name: 'Team' });
    assert.deepEqual(undecidedPasswords(await run([])), [], 'it is there already and stays as it is');
    assert.deepEqual(undecidedPasswords(await run([{ id: 1, newName: 'Lobby 2' }])).map((o) => o.name), ['Team'], 'under the renamed channel it is new');
    assert.equal(target.created.length, 0);
  });
});

it('the check knows a chosen name that something else of the source has, as the run does', async () => {
  const target = new Target('another');
  const choices = { groups: [{ kind: 'serverGroup' as const, id: 6, newName: 'Moderators' }], channels: [{ id: 1, newName: 'Staff' }, { id: 2, noPassword: true }] };
  const taken = (outcomes: SnapshotRestoreOutcome[]) => outcomes.filter((o) => o.status === 'name-taken' || o.reason === 'name-taken').map((o) => `${o.kind} ${o.name}`);
  const checked = taken(await migrate(target, fakePrisma(), 1, 1, snap, choices, { dryRun: true }));
  assert.equal(checked.length, 2);
  assert.deepEqual(checked, taken(await migrate(target, fakePrisma(), 1, 1, snap, choices, {})));
});

describe('migrate when something goes wrong', () => {
  const names = (target: Target) => target.created.map(([, p]) => p.channel_name ?? p.name);
  const failOn = (target: Target, when: (command: string, p: Record<string, any>) => boolean) => {
    const execute = target.execute.bind(target);
    target.execute = async (sid, command, p = {}) => { if (when(command, p)) throw Object.assign(new Error('refused'), { code: 2568 }); return execute(sid, command, p); };
  };

  it('nothing lands in the same-named channel when the one with the chosen name does not come', async () => {
    const target = new Target('another');
    target.channels.set(71, { pid: 70, name: 'Team' });
    const deeper = { ...snap, channels: new Map([...snap.channels, [4, channel(4, 2, 'Room')]]) };
    const choices = { channels: [{ id: 1, newName: 'Lobby 2' }, { id: 2, noPassword: true }] };
    failOn(target, (command, p) => command === 'channelcreate' && p.channel_name === 'Lobby 2');
    const outcomes = await migrate(target, fakePrisma(), 1, 1, deeper, choices, {});
    assert.deepEqual(outcomes.filter((o) => o.kind === 'channel').map(brief), ['channel Lobby failed', 'channel Staff created', 'channel Team skipped parent-missing', 'channel Room skipped parent-missing']);
    // the check says the same when the chosen name is taken as well
    target.channels.set(72, { pid: 0, name: 'Lobby 2' });
    const checked = await migrate(target, fakePrisma(), 1, 1, deeper, choices, { dryRun: true });
    assert.deepEqual(checked.filter((o) => o.kind === 'channel').map(brief), ['channel Lobby name-taken', 'channel Staff name-taken', 'channel Team skipped parent-missing', 'channel Room skipped parent-missing']);
  });

  it('tells what was created when TeamSpeak stops answering between the groups and the channels', async () => {
    const target = new Target('another');
    failOn(target, (command) => command === 'channellist');
    const outcomes = await migrate(target, fakePrisma(), 1, 1, snap, {}, {});
    assert.deepEqual(outcomes.map(brief), ['serverGroup Server Admin skipped name-taken', 'serverGroup Moderators created', 'channelGroup Operator created', 'channel Lobby failed', 'channel Team failed', 'channel Staff failed']);
    assert.match(outcomes.at(-1)!.message!, /refused/);
    await assert.rejects(migrate(target, fakePrisma(), 1, 1, { ...snap, serverGroups: new Map(), channelGroups: new Map() }, {}, {}), /refused/, 'nothing was created: an error stays one');
  });

  it('a channel that had a password never comes over open without the decision, even if its name became free after the check', async () => {
    const target = new Target('another');
    target.channels.set(71, { pid: 70, name: 'Team' });
    assert.deepEqual(undecidedPasswords(await migrate(target, fakePrisma(), 1, 1, snap, {}, { dryRun: true })), []);
    target.channels.delete(71);
    const team = (await migrate(target, fakePrisma(), 1, 1, snap, {}, {})).find((o) => o.name === 'Team')!;
    assert.deepEqual([brief(team), names(target).includes('Team')], ['channel Team skipped password-undecided', false]);
  });

  it('two running sources with the same unique id are told apart, and a position is only named among siblings', async () => {
    const target = new Target('another');
    const db = fakePrisma();
    await migrate(target, db, 1, 1, snap, { channels: [{ id: 2, noPassword: true }] }, { from: '2:1' });
    const other = { ...snap, serverGroups: new Map([[9, { id: 9, name: 'VIP', perms: new Map() }]]) };
    assert.equal(brief((await migrate(target, db, 1, 1, other, {}, { from: '3:1' }))[0]), 'serverGroup VIP created', 'id 9 of the other server is another group');
    assert.equal(brief((await migrate(target, db, 1, 1, other, {}, { from: '3:1' }))[0]), 'serverGroup VIP skipped already-restored');
    [...target.channels.values()].find((c) => c.name === 'Staff')!.pid = 70; // moved by an admin since
    const later = { ...snap, channels: new Map([...snap.channels, [5, { ...channel(5, 0, 'New'), order: 3 }]]) };
    await migrate(target, db, 1, 1, later, {}, { from: '2:1' });
    assert.equal(target.created.find(([, p]) => p.channel_name === 'New')![1].channel_order, undefined);
  });
});

describe('checkMigration', () => {
  const ready = (kind: SnapshotRestoreOutcome['kind'], oldId: number) => ({ kind, oldId, name: '', status: 'ready' as const, permissions: 0, references: [] });
  const all = [ready('serverGroup', 9), ready('channelGroup', 5), ready('channel', 2), ready('channel', 3)];

  it('names the rights that are missing for what is to be created, and what cannot come along', async () => {
    const target = new Target('another');
    Object.assign(target.rights, { b_channel_create_child: 0, b_channel_create_with_topic: null, b_channel_create_with_banner: 0, i_permission_modify_power: 75, i_channel_create_modify_with_codec_maxquality: 5 });
    const check = await checkMigration(target, 1, snap, all);
    assert.deepEqual(check.missingRights, [
      { perm: 'b_channel_create_child', need: 1, has: 0 },
      { perm: 'i_channel_create_modify_with_codec_maxquality', need: 6, has: 5 },
      { perm: 'i_permission_modify_power', need: 80, has: 75 },
    ], 'not the banner right (no banner), not a right this version does not know, and no limit for a talk power of 500');
    assert.deepEqual(check.leftOut, { members: 2, channelMembers: 1, clientPermissions: 2, icons: 1 });
    assert.deepEqual(check.cannotGive, [], 'b_permission_modify_power_ignore gives everything');
  });

  it('names what the login may not give: a permission needs its own grant, set and not above the own power', async () => {
    const target = new Target('another');
    Object.assign(target.rights, { b_permission_modify_power_ignore: 0, i_permission_modify_power: 80, i_needed_modify_power_client_talk_power: 0, i_needed_modify_power_icon_id: 90, i_needed_modify_power_channel_needed_modify_power: 75 });
    assert.deepEqual((await checkMigration(target, 1, snap, all)).cannotGive, ['i_client_talk_power', 'i_icon_id']);
    const grant = 'i_needed_modify_power_client_poke_power'; // a grant in a group: handed on only up to the own power
    const withGrant = (value: number) => ({ ...snap, serverGroups: new Map([[9, { id: 9, name: 'G', perms: new Map([[grant, perm(value)]]) }]]) });
    target.rights[grant] = 75;
    for (const [value, expected] of [[80, []], [81, [grant]]] as const) assert.deepEqual((await checkMigration(target, 1, withGrant(value), [ready('serverGroup', 9)])).cannotGive, expected);
  });

  it('asks only for what is to be created; the snapshot for backup and comparison is always needed', async () => {
    const target = new Target('another');
    Object.assign(target.rights, { b_channel_create_child: 0, b_virtualserver_snapshot_create: 0 });
    const check = await checkMigration(target, 1, snap, [ready('serverGroup', 9), { ...ready('channel', 2), status: 'name-taken' }]);
    assert.deepEqual(check.missingRights, [{ perm: 'b_virtualserver_snapshot_create', need: 1, has: 0 }]);
  });

  it('says so when the login may not look up its own rights', async () => {
    const target = new Target('another');
    target.rights.b_client_permissionoverview_own = 0;
    const check = await checkMigration(target, 1, snap, all);
    assert.deepEqual([check.rightsUnknown, check.missingRights, check.leftOut.members], [true, [], 2]);
  });
});
