// restoreChannels against a stand-in TeamSpeak answering like 6.0.0-beta13.1 did when measured
// (771 taken name under the same parent, 768 unknown parent, new ids, two default permissions on a new
// channel, the creating query client moved in, sometimes a bare ok without the cid).
// Fixture a: channels 1 Default, 2 "Fixture Parent" (password, description), 3 "Fixture Child" (in 2,
// needed talk power 55), 4 "Fixture Other". The live run is in the PR.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSnapshot } from './ts-snapshot.js';
import { restoreChannels } from './snapshot-restore-channels.js';
import { fakePrisma, listCommand, serverAnswer } from './snapshot-restore.test-helpers.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'snapshots');
const snap = readSnapshot(JSON.parse(fs.readFileSync(path.join(dir, 'a.json'), 'utf8')));

class FakeTs {
  uid = snap.uid;
  calls: Array<[string, Record<string, any>]> = [];
  next = 50;
  bareOk = false;
  refuse?: string;
  channels = new Map<number, { pid: number; name: string; params: Record<string, any>; perms: Map<string, number> }>();
  me = { clid: 7, cid: 1 };
  constructor() {
    this.channels.set(1, { pid: 0, name: 'Default Channel', params: {}, perms: new Map() });
    this.channels.set(4, { pid: 0, name: 'Fixture Other', params: {}, perms: new Map() }); // 2 and 3 were deleted
  }
  err(code: number, message: string) { return Object.assign(new Error(message), { code }); }
  executeJsonBody = listCommand((sid, command, row) => this.execute(sid, command, row));
  async execute(_sid: number, command: string, p: Record<string, any> = {}) {
    const server = serverAnswer(command, this.uid);
    if (server) return server;
    this.calls.push([command, p]);
    switch (command) {
      case 'channellist': return [...this.channels].map(([cid, c]) => ({ cid: String(cid), pid: String(c.pid), channel_name: c.name }));
      case 'whoami': return [{ client_id: String(this.me.clid), client_channel_id: String(this.me.cid) }];
      case 'channelcreate': {
        const cpid = Number(p.cpid ?? 0);
        if (cpid && !this.channels.has(cpid)) throw this.err(768, 'invalid channelID');
        if ([...this.channels.values()].some((c) => c.pid === cpid && c.name === p.channel_name)) throw this.err(771, 'channel name is already in use');
        const cid = this.next++;
        this.channels.set(cid, { pid: cpid, name: p.channel_name, params: p, perms: new Map([['i_channel_needed_permission_modify_power', 100], ['i_channel_needed_delete_power', 100]]) });
        this.me.cid = cid; // TeamSpeak moves the creator in
        return this.bareOk ? [] : [{ cid: String(cid) }];
      }
      case 'channeladdperm': this.channels.get(Number(p.cid))!.perms.set(p.permsid, Number(p.permvalue)); return [];
      case 'channelpermlist': return [...this.channels.get(Number(p.cid))!.perms.keys()].map((permsid) => ({ permsid }));
      case 'channeldelperm': this.channels.get(Number(p.cid))!.perms.delete(p.permsid); return [];
      case 'channelgrouplist': if (this.refuse === command) throw this.err(2568, 'refused'); return [{ cgid: '12' }];
      case 'clientgetdbidfromuid': if (p.cluid === 'uid-41') throw this.err(512, 'invalid clientID'); return [{ cldbid: `1${p.cluid.slice(4)}` }];
      case 'setclientchannelgroup': case 'channelclientaddperm': if (this.refuse === command) throw this.err(3329, 'blocked'); return [];
      case 'clientmove': if (this.me.cid === Number(p.cid)) throw this.err(770, 'already member of channel'); this.me.cid = Number(p.cid); return [];
    }
    throw new Error(`unexpected ${command}`);
  }
}

const sum = (outs: any[]) => outs.map((o) => `${o.oldId}:${o.status}${o.role ? `:${o.role}` : ''}${o.reason ? `:${o.reason}` : ''}`);

describe('restoreChannels', () => {
  it('preview of a child brings its deleted parent; preview of a parent offers its deleted child', async () => {
    const ts = new FakeTs();
    assert.deepEqual(sum(await restoreChannels(ts, fakePrisma(), 1, 1, snap, [{ id: 3 }], { dryRun: true })), ['2:ready:parent', '3:ready']);
    assert.deepEqual(sum(await restoreChannels(ts, fakePrisma(), 1, 1, snap, [{ id: 2 }], { dryRun: true })), ['2:ready', '3:ready:child']);
    assert.deepEqual(ts.calls.map((c) => c[0]), ['channellist', 'channellist'], 'a preview only reads the channel list');
  });

  it('restores parent then child in place, with fields, permissions and a new password; the query client goes back', async () => {
    const ts = new FakeTs();
    const outs = await restoreChannels(ts, fakePrisma(), 1, 1, snap, [{ id: 2, password: 'new-secret' }, { id: 3 }], {});
    assert.deepEqual(sum(outs), ['2:created', '3:created']);
    const [p, c] = outs;
    const parent = ts.channels.get(p.newId!)!;
    const child = ts.channels.get(c.newId!)!;
    assert.equal(parent.pid, 0);
    assert.equal(parent.params.channel_order, snap.channels.get(2)!.order, 'below the same channel as before');
    assert.equal(parent.params.channel_description, 'line one\nline | two');
    assert.equal(parent.params.channel_password, 'new-secret');
    assert.equal(p.password, 'set');
    assert.equal(child.pid, p.newId, 'the child goes under the NEW parent');
    assert.deepEqual([...child.perms].sort(), [...snap.channels.get(3)!.perms].map(([k, v]) => [k, v.value]).sort(), 'exactly the snapshot permissions');
    assert.ok(!('channel_password' in child.params) && c.password === undefined, 'the child had no password');
    assert.equal(ts.me.cid, 1, 'query client back in its channel');
  });

  it('clients get their channel group (under its new id) and own permissions back, but not out of another server\'s snapshot', async () => {
    const perm = (value: number) => ({ value, negated: false, skip: false });
    const held = { ...snap, clients: new Map([40, 41, 42].map((cldbid) => [cldbid, { cldbid, uid: `uid-${cldbid}`, name: 'Anna' }] as const)),
      channelGroupMembers: new Map([[3, new Map([[40, 9], [41, 9], [42, 77]])]]), channelClientPerms: new Map([[3, new Map([[40, new Map([['i_client_talk_power', perm(5)]])]])]]) };
    const run = async (uid: string, refuse?: string) => {
      const ts = new FakeTs();
      ts.refuse = refuse;
      ts.uid = uid;
      const db = fakePrisma();
      await db.restoredId.create({ data: { sourceUid: snap.uid, kind: 'channelGroup', oldId: 9, newId: 12 } });
      return { ts, clients: (await restoreChannels(ts, db, 1, 1, held, [{ id: 2 }, { id: 3 }], {})).find((o) => o.oldId === 3)!.clients, given: ts.calls.filter(([c]) => /^setclient|^channelclient/.test(c)) };
    };
    const { clients, given, ts } = await run(snap.uid);
    const cid = [...ts.channels].find(([, c]) => c.name === 'Fixture Child')![0];
    assert.deepEqual(given, [
      ['setclientchannelgroup', { cid, cldbid: 140, cgid: 12 }], ['channelclientaddperm', { cid, cldbid: 140, permsid: 'i_client_talk_power', permvalue: 5 }],
    ], 'under the database id the client has now');
    assert.deepEqual(clients, { inSnapshot: 3, restored: 1, missing: 1, failures: [{ perm: 'Anna (#42): #77', message: '', reason: 'group-missing' }] });
    // The channel is there by then, so the result has to come through, and nothing more is asked of a server that blocks.
    const stopped = (message: string) => ({ inSnapshot: 3, restored: 0, missing: 0, failures: [{ perm: '', message, reason: 'stopped' }] });
    assert.deepEqual((await run(snap.uid, 'channelgrouplist')).clients, stopped('refused (2568)'));
    const blocked = await run(snap.uid, 'setclientchannelgroup');
    assert.deepEqual([blocked.clients, blocked.given.length], [stopped('blocked (3329)'), 1]);
    assert.deepEqual([(await run('another')).clients, (await run('another')).given], [undefined, []]);
  });

  it('a server that blocks while permissions are set is not asked again: the channel is told, its child is not created', async () => {
    const ts = new FakeTs();
    ts.executeJsonBody = async (_sid, command) => { ts.calls.push([command, {}]); throw ts.err(3329, 'blocked'); };
    const outs = await restoreChannels(ts, fakePrisma(), 1, 1, snap, [{ id: 2 }, { id: 3 }], {});
    assert.equal(ts.calls.at(-1)![0], 'channeladdperm', 'nothing after the refusal, not even the way back for the query client');
    assert.deepEqual(outs.map((o) => [o.oldId, o.status, o.message]), [[2, 'created', undefined], [3, 'failed', 'blocked (3329)']]);
    assert.equal(outs[0].permFailures!.length, snap.channels.get(2)!.perms.size);
  });

  it('a channel that had a password and gets none says so', async () => {
    const ts = new FakeTs();
    const [o] = await restoreChannels(ts, fakePrisma(), 1, 1, snap, [{ id: 2 }], {});
    assert.equal(o.password, 'none');
    assert.ok(!('channel_password' in ts.channels.get(o.newId!)!.params));
  });

  it('a run restores only the listed children', async () => {
    const ts = new FakeTs();
    assert.deepEqual(sum(await restoreChannels(ts, fakePrisma(), 1, 1, snap, [{ id: 2 }], {})), ['2:created']);
  });

  it('a taken name: preview says so and its child cannot follow; another name creates both; a repeat skips', async () => {
    const ts = new FakeTs();
    ts.channels.set(9, { pid: 0, name: 'Fixture Parent', params: {}, perms: new Map() });
    assert.deepEqual(sum(await restoreChannels(ts, fakePrisma(), 1, 1, snap, [{ id: 2 }, { id: 3 }], { dryRun: true })), ['2:name-taken', '3:skipped:parent-missing']);
    const outs = await restoreChannels(ts, fakePrisma(), 1, 1, snap, [{ id: 2, newName: 'Fixture Parent old' }, { id: 3 }], {});
    assert.deepEqual(sum(outs), ['2:created', '3:created']);
    assert.equal(ts.channels.get(outs[0].newId!)!.name, 'Fixture Parent old');
    // Again: the deleted parent comes along, its name is taken now, so neither is created twice.
    assert.deepEqual(sum(await restoreChannels(ts, fakePrisma(), 1, 1, snap, [{ id: 3 }], {})), ['2:skipped:parent:name-taken', '3:skipped:parent-missing']);
  });

  it("another server's snapshot: ids mean nothing, a channel goes under the same-named parent", async () => {
    const ts = new FakeTs();
    ts.uid = 'another';
    // Here 2 is a channel of its own, and the parent is there under another id with a child of another name.
    ts.channels.set(2, { pid: 0, name: 'Something else', params: {}, perms: new Map() });
    ts.channels.set(30, { pid: 0, name: 'Fixture Parent', params: {}, perms: new Map() });
    const choices = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];
    assert.deepEqual(sum(await restoreChannels(ts, fakePrisma(), 1, 1, snap, choices, { dryRun: true })).sort(), ['1:name-taken', '2:name-taken', '3:ready', '4:name-taken']);
    const db = fakePrisma();
    const outs = await restoreChannels(ts, db, 1, 1, snap, choices, {});
    assert.deepEqual(sum(outs).sort(), ['1:skipped:name-taken', '2:skipped:name-taken', '3:created', '4:skipped:name-taken']);
    assert.equal(ts.channels.get(outs.find((o) => o.oldId === 3)!.newId!)!.pid, 30);
    // With another name for the parent its child follows it there, in the preview too.
    const renamed = [{ id: 2, newName: 'Fixture Parent 2' }, { id: 3 }];
    const db2 = fakePrisma();
    assert.deepEqual(sum(await restoreChannels(ts, db2, 1, 1, snap, renamed, { dryRun: true })), ['2:ready', '3:ready']);
    const again = await restoreChannels(ts, db2, 1, 1, snap, renamed, {});
    assert.equal(ts.channels.get(again[1].newId!)!.pid, again[0].newId);
    // A repeat finds both.
    assert.deepEqual(sum(await restoreChannels(ts, db2, 1, 1, snap, renamed, {})), ['2:skipped:already-restored', '3:skipped:already-restored']);
  });

  it('a too long name, an unknown or still existing channel are refused', async () => {
    const ts = new FakeTs();
    assert.deepEqual(sum(await restoreChannels(ts, fakePrisma(), 1, 1, snap, [{ id: 2, newName: 'x'.repeat(41) }, { id: 4 }, { id: 999 }], {})),
      ['4:skipped:still-exists', '999:skipped:not-in-snapshot', '2:skipped:invalid-name']);
    assert.ok(!ts.calls.some(([c]) => c === 'channelcreate'));
  });

  it('a bare ok without the cid finds the new channel by name and parent', async () => {
    const ts = new FakeTs();
    ts.bareOk = true;
    const outs = await restoreChannels(ts, fakePrisma(), 1, 1, snap, [{ id: 2 }, { id: 3 }], {});
    assert.deepEqual(sum(outs), ['2:created', '3:created']);
    assert.equal(ts.channels.get(outs[1].newId!)!.pid, outs[0].newId);
  });

  it('lists the manager places naming the old channel id', async () => {
    const db = fakePrisma({ widget: [{ id: 4, name: 'Page', token: 't', visibleChannels: '[2,3]', bannerChannels: '[]' }] });
    const outs = await restoreChannels(new FakeTs(), db, 1, 1, snap, [{ id: 3 }], {});
    const place = { where: 'widget', detail: 'Page', field: 'visibleChannels', key: 'widget:4:visibleChannels' };
    assert.deepEqual(outs.map((o) => [o.oldId, o.newId, o.references]), [[2, 50, [place]], [3, 51, [place]]]);
  });

  it('a later run puts a subchannel into the parent restored before, under its new id and name', async () => {
    const ts = new FakeTs();
    const db = fakePrisma();
    assert.deepEqual(sum(await restoreChannels(ts, db, 1, 1, snap, [{ id: 2 }], {})), ['2:created']);
    ts.channels.get(50)!.name = 'Renamed parent';
    assert.deepEqual(sum(await restoreChannels(ts, db, 1, 1, snap, [{ id: 3 }], { dryRun: true })), ['3:ready'], 'the parent is not brought along again');
    const [child] = await restoreChannels(ts, db, 1, 1, snap, [{ id: 3 }], {});
    assert.equal(ts.channels.get(child.newId!)!.pid, 50);
    const again = await restoreChannels(ts, db, 1, 1, snap, [{ id: 2 }, { id: 3 }], {});
    assert.deepEqual(again.map((o) => [o.reason, o.newId]), [['already-restored', 50], ['already-restored', 51]]);
  });

  it('does not guess between two channels the parent was restored as', async () => {
    const ts = new FakeTs();
    const db = fakePrisma();
    for (const newId of [60, 61]) {
      await db.restoredId.create({ data: { sourceUid: snap.uid, kind: 'channel', oldId: 2, newId } });
      ts.channels.set(newId, { pid: 0, name: `P${newId}`, params: {}, perms: new Map() });
    }
    assert.deepEqual(sum(await restoreChannels(ts, db, 1, 1, snap, [{ id: 3 }], {})), ['3:skipped:ambiguous']);
    assert.ok(!ts.calls.some(([c]) => c === 'channelcreate'));
  });
});
