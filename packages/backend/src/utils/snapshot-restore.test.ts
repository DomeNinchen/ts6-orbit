// restoreGroups against a stand-in TeamSpeak that answers like 6.0.0-beta13.1 did when measured
// (1282 taken name, new ids never reused, default permissions on a new group, 2562 unknown
// permission, 512 unknown client, 2561 already a member). The live run is in the PR.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeSnapshot, parseSnapshotText } from './ts-snapshot.js';
import { restoreGroups, sendPerms } from './snapshot-restore.js';
import { fakePrisma, listCommand, serverAnswer } from './snapshot-restore.test-helpers.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'snapshots');
// Snapshot a (groups 9 "Fixture Moderators", 10 "Fixture Gone", channel group 9) with two members of group 10 added.
const text = decodeSnapshot(JSON.parse(fs.readFileSync(path.join(dir, 'a.json'), 'utf8'))).text
  .replace('end_groups|end_relations|channel_groups', 'end_groups|iid=0 cldbid=50 gid=10|iid=0 cldbid=51 gid=10|end_relations|channel_groups');
const snap = parseSnapshotText(text);
for (const cldbid of [50, 51]) snap.clients.set(cldbid, { cldbid, uid: `uid-${cldbid}`, name: `Client ${cldbid}` });

class FakeTs {
  uid = snap.uid;
  calls: string[] = [];
  nextId = 20;
  groups = new Map<string, { id: number; name: string; type: number; perms: Map<string, string> }>();
  members = new Set<string>();
  /** The database id each unique id has now. */
  clients = new Map([['uid-50', 150]]);
  refuse: number | null = null;
  denyPerm: string | null = null;
  constructor() {
    this.groups.set('s9', { id: 9, name: 'Fixture Moderators', type: 1, perms: new Map() }); // 10 was deleted
    this.groups.set('s1', { id: 1, name: 'Guest Server Query', type: 2, perms: new Map() });
  }
  executeJsonBody = listCommand((sid, command, row) => this.execute(sid, command, row));
  err(code: number, message: string) { return Object.assign(new Error(message), { code }); }
  async execute(_sid: number, command: string, p: Record<string, any> = {}) {
    this.calls.push(command);
    const server = serverAnswer(command, this.uid);
    if (server) return server;
    const kind = command.startsWith('server') ? 's' : 'c';
    const key = (id: unknown) => `${kind}${id}`;
    switch (command) {
      case 'servergrouplist': case 'channelgrouplist':
        return [...this.groups.entries()].filter(([k]) => k[0] === kind).map(([, g]) => ({ [kind === 's' ? 'sgid' : 'cgid']: String(g.id), name: g.name, type: String(g.type) }));
      case 'servergroupadd': case 'channelgroupadd': {
        if ([...this.groups.entries()].some(([k, g]) => k[0] === kind && g.type === 1 && g.name === p.name)) throw this.err(1282, 'database duplicate entry');
        if (String(p.name).length > 30) throw this.err(1541, 'invalid parameter size');
        const id = this.nextId++;
        const perms = new Map([['i_group_needed_modify_power', '100'], ['i_group_needed_member_add_power', '100'], ['i_group_needed_member_remove_power', '100']]);
        if (kind === 's') perms.set('b_group_is_permanent', '1');
        this.groups.set(key(id), { id, name: p.name, type: 1, perms });
        return [{ [kind === 's' ? 'sgid' : 'cgid']: String(id) }];
      }
      case 'servergroupaddperm': case 'channelgroupaddperm': {
        if (p.permsid === this.denyPerm) throw Object.assign(this.err(2568, 'insufficient client permissions'), { failedPermission: 'i_permission_modify_power' });
        if (p.permsid === 'i_unknown_perm') throw this.err(2562, 'invalid permission ID');
        this.groups.get(key(p.sgid ?? p.cgid))!.perms.set(p.permsid, `${p.permvalue}/${p.permnegated ?? 0}/${p.permskip ?? 0}`);
        return [];
      }
      case 'servergrouppermlist': case 'channelgrouppermlist':
        return [...this.groups.get(key(p.sgid ?? p.cgid))!.perms.keys()].map((permsid) => ({ permsid }));
      case 'servergroupdelperm': case 'channelgroupdelperm':
        this.groups.get(key(p.sgid ?? p.cgid))!.perms.delete(p.permsid);
        return [];
      case 'clientgetdbidfromuid':
        if (!this.clients.has(p.cluid)) throw this.err(512, 'invalid clientID');
        return [{ cluid: p.cluid, cldbid: String(this.clients.get(p.cluid)) }];
      case 'servergroupaddclient':
        if (this.refuse) throw this.err(this.refuse, 'refused');
        if (this.members.has(`${p.sgid}:${p.cldbid}`)) throw this.err(2561, 'duplicate entry');
        this.members.add(`${p.sgid}:${p.cldbid}`);
        return [];
    }
    throw new Error(`unexpected ${command}`);
  }
}

/** A manager database where a flow names old group 10. */
const withFlow = () => fakePrisma({ botFlow: [{ id: 1, name: 'Welcome', version: 1, flowData: JSON.stringify({ nodes: [{ id: 'n1', type: 'action_groupAdd', label: 'Give VIP', config: { groupId: '10' } }] }) }] });

const gone = { kind: 'serverGroup' as const, id: 10 };

describe('sendPerms', () => {
  const rows = ['a', 'b', 'c', 'd', 'e'].map((permsid) => ({ sgid: 5, permsid }));
  /** Sets nothing of a list with a refused permission in it, like TeamSpeak. */
  const server = (codeFor: (permsids: string[], n: number) => number | undefined) => {
    const [sent, set]: string[][] = [[], []];
    const run = async (list: Array<{ permsid: string }>) => {
      const permsids = list.map((r) => r.permsid);
      sent.push(permsids.join(''));
      const code = codeFor(permsids, sent.length);
      if (code) throw Object.assign(new Error('refused'), { code });
      set.push(...permsids);
      return [];
    };
    return { sent, set, client: { execute: (_s: number, _c: string, p?: any) => run([p]), executeJsonBody: (_s: number, _c: string, p: any) => run(p) } };
  };

  it('sends one command, and finds the refused one of a list', async () => {
    const all = server(() => undefined);
    assert.deepEqual([await sendPerms(all.client, 1, 'servergroupaddperm', rows), all.sent], [{ failures: [] }, ['abcde']]);
    const one = server((p) => (p.includes('d') ? 2562 : undefined));
    assert.deepEqual(await sendPerms(one.client, 1, 'servergroupaddperm', rows), { failures: [{ perm: 'd', message: 'refused (2562)' }] });
    assert.deepEqual(one.set, ['a', 'b', 'c', 'e']);
    assert.deepEqual(await sendPerms(one.client, 1, 'servergroupaddperm', []), { failures: [] });
  });

  it('sends nothing more once TeamSpeak counts it as a flood or does not answer', async () => {
    for (const code of [524, 3329, -1]) {
      const s = server((p, n) => (n === 1 ? 2562 : p.includes('a') ? undefined : code));
      const r = await sendPerms(s.client, 1, 'servergroupaddperm', rows);
      assert.deepEqual([s.sent, r.failures.map((f) => f.perm), typeof r.stopped], [['abcde', 'ab', 'cde'], ['c', 'd', 'e'], 'string'], String(code));
    }
  });
});

describe('restoreGroups', () => {
  it('a server that blocks in the middle of a group is not asked again, and the result says what is missing', async () => {
    const ts = new FakeTs();
    const db = fakePrisma();
    ts.executeJsonBody = async (_sid, command) => { ts.calls.push(command); throw ts.err(3329, 'blocked'); };
    const outcomes = await restoreGroups(ts, db, 1, 1, snap, [gone, { kind: 'channelGroup', id: 9 }], { members: true });
    assert.equal(ts.calls.at(-1), 'servergroupaddperm');
    assert.equal(ts.calls.filter((c) => c === 'servergroupaddperm').length, 1);
    assert.deepEqual(outcomes.map((o) => [o.status, o.message]), [['created', undefined], ['failed', 'blocked (3329)']]);
    assert.equal(outcomes[0].permFailures!.length, snap.serverGroups.get(10)!.perms.size);
    assert.deepEqual([outcomes[0].members!.failed, outcomes[0].members!.message], [2, 'blocked (3329)']);
  });

  it('preview: ready, nothing sent but the group lists', async () => {
    const ts = new FakeTs();
    const [o] = await restoreGroups(ts, fakePrisma(), 1, 1, snap, [gone], { dryRun: true });
    assert.equal(o.status, 'ready');
    assert.equal(o.name, 'Fixture Gone');
    assert.equal(o.permissions, snap.serverGroups.get(10)!.perms.size);
    assert.deepEqual(o.members, { inSnapshot: 2 });
    assert.deepEqual(ts.calls, ['serverinfo', 'serverlist', 'servergrouplist']);
  });

  it('creates the group with exactly the snapshot permissions, and a repeat creates nothing twice', async () => {
    const ts = new FakeTs();
    const [o] = await restoreGroups(ts, fakePrisma(), 1, 1, snap, [gone], {});
    assert.equal(o.status, 'created');
    assert.equal(o.newId, 20);
    assert.equal(o.permFailures, undefined);
    const want = [...snap.serverGroups.get(10)!.perms].map(([k, v]) => `${k}=${v.value}/${v.negated ? 1 : 0}/${v.skip ? 1 : 0}`).sort();
    assert.deepEqual([...ts.groups.get('s20')!.perms].map(([k, v]) => `${k}=${v}`).sort(), want);
    assert.equal(o.members?.added, undefined, 'members only with the checkbox');

    const [again] = await restoreGroups(ts, fakePrisma(), 1, 1, snap, [gone], {});
    assert.equal(again.status, 'skipped');
    assert.equal(again.reason, 'name-taken');
    assert.equal(ts.groups.size, 3);
  });

  it('remembers the new id: a later run finds the group under it, also renamed, and says what still names the old one', async () => {
    const ts = new FakeTs();
    const db = withFlow();
    const place = { where: 'flow', detail: 'Welcome / Give VIP', field: 'groupId', key: 'flow:1:n1:groupId' };
    const [first] = await restoreGroups(ts, db, 1, 1, snap, [gone], {});
    assert.deepEqual([first.newId, first.references], [20, [place]]);
    ts.groups.get('s20')!.name = 'Renamed';
    const [again] = await restoreGroups(ts, db, 1, 1, snap, [{ ...gone, newName: 'Another' }], {});
    assert.deepEqual([again.status, again.reason, again.newId, again.references], ['skipped', 'already-restored', 20, [place]]);
    ts.groups.delete('s20'); // deleted once more: it can come back once more
    const [third] = await restoreGroups(ts, db, 1, 1, snap, [gone], {});
    assert.deepEqual([third.status, third.newId], ['created', 21]);
    ts.groups.set('s20', { id: 20, name: 'Twice', type: 1, perms: new Map() });
    const [twice] = await restoreGroups(ts, db, 1, 1, snap, [gone], { dryRun: true });
    assert.deepEqual([twice.status, twice.reason, twice.newId], ['skipped', 'ambiguous', undefined]);
  });

  it("ids in another server's snapshot are not the ones the settings here mean", async () => {
    const ts = new FakeTs();
    ts.uid = 'another';
    const [o] = await restoreGroups(ts, withFlow(), 1, 1, snap, [gone], { members: true });
    assert.deepEqual([o.status, o.references], ['created', []]);
    // Database id 50 is somebody else here: nobody is added, also when asked to.
    assert.deepEqual([o.members, ts.members.size], [undefined, 0]);
    // Its id 9 is some other group here, and "Fixture Moderators" is there under another id.
    ts.groups.set('s9', { id: 9, name: 'Somebody else', type: 1, perms: new Map() });
    const mods = { kind: 'serverGroup' as const, id: 9 };
    assert.equal((await restoreGroups(ts, fakePrisma(), 1, 1, snap, [mods], { dryRun: true }))[0].status, 'ready');
    ts.groups.set('s30', { id: 30, name: 'Fixture Moderators', type: 1, perms: new Map() });
    assert.equal((await restoreGroups(ts, fakePrisma(), 1, 1, snap, [mods], { dryRun: true }))[0].status, 'name-taken');
  });

  it('a taken name: preview says so; another name creates it; a too long or empty one is refused', async () => {
    const ts = new FakeTs();
    const moderators = { kind: 'serverGroup' as const, id: 9 };
    ts.groups.delete('s9');
    ts.groups.set('s15', { id: 15, name: 'Fixture Moderators', type: 1, perms: new Map() }); // same name, other id
    const [p] = await restoreGroups(ts, fakePrisma(), 1, 1, snap, [moderators], { dryRun: true });
    assert.equal(p.status, 'name-taken');
    const [p2] = await restoreGroups(ts, fakePrisma(), 1, 1, snap, [{ ...moderators, newName: 'Moderators old' }], { dryRun: true });
    assert.deepEqual([p2.status, p2.createdAs], ['ready', 'Moderators old']);
    const [bad] = await restoreGroups(ts, fakePrisma(), 1, 1, snap, [{ ...moderators, newName: 'x'.repeat(31) }], { dryRun: true });
    assert.deepEqual([bad.status, bad.reason], ['skipped', 'invalid-name']);
    const [blank] = await restoreGroups(ts, fakePrisma(), 1, 1, snap, [{ ...moderators, newName: '  ' }], {});
    assert.deepEqual([blank.status, blank.reason], ['skipped', 'invalid-name']);
    const [run] = await restoreGroups(ts, fakePrisma(), 1, 1, snap, [{ ...moderators, newName: ' Moderators old ' }], {});
    assert.deepEqual([run.status, run.createdAs, ts.groups.get(`s${run.newId}`)?.name], ['created', 'Moderators old', 'Moderators old']);
    const [skip] = await restoreGroups(ts, fakePrisma(), 1, 1, snap, [moderators], {});
    assert.deepEqual([skip.status, skip.reason], ['skipped', 'name-taken']);
  });

  it('a group still on the server, or not in the snapshot, is left alone', async () => {
    const ts = new FakeTs();
    const [still, missing] = await restoreGroups(ts, fakePrisma(), 1, 1, snap, [{ kind: 'serverGroup', id: 9 }, { kind: 'serverGroup', id: 999 }], {});
    assert.deepEqual([still.status, still.reason], ['skipped', 'still-exists']);
    assert.deepEqual([missing.status, missing.reason], ['skipped', 'not-in-snapshot']);
    assert.ok(!ts.calls.includes('servergroupadd'));
  });

  it('a permission that cannot be set is reported and the group is kept', async () => {
    const ts = new FakeTs();
    ts.denyPerm = 'i_icon_id';
    const s2 = parseSnapshotText(text.replace('name=Fixture\\sGone ', 'name=Fixture\\sGone permid=i_unknown_perm permvalue=1 permskip=0 permnegated=0|'));
    const [o] = await restoreGroups(ts, fakePrisma(), 1, 1, s2, [gone], {});
    assert.equal(o.status, 'created');
    assert.deepEqual(o.permFailures?.map((f) => f.perm).sort(), ['i_icon_id', 'i_unknown_perm']);
    assert.match(o.permFailures!.find((f) => f.perm === 'i_icon_id')!.message, /2568, i_permission_modify_power/);
    assert.ok(ts.groups.get('s20'));
  });

  it('members only with the checkbox: still-known clients added under the id they have now, gone ones counted', async () => {
    const ts = new FakeTs();
    const [o] = await restoreGroups(ts, fakePrisma(), 1, 1, snap, [gone], { members: true });
    assert.deepEqual(o.members, { inSnapshot: 2, added: 1, missing: 1, failed: 0 });
    assert.ok(ts.members.has('20:150'));
  });

  it('says why members were not added, and does not ask on once TeamSpeak blocks', async () => {
    for (const [code, tries] of [[2568, 2], [3329, 1]]) {
      const ts = new FakeTs();
      ts.clients.set('uid-51', 151);
      ts.refuse = code;
      const [o] = await restoreGroups(ts, fakePrisma(), 1, 1, snap, [gone], { members: true });
      assert.deepEqual(o.members, { inSnapshot: 2, added: 0, missing: 0, failed: 2, message: `refused (${code})` });
      assert.equal(ts.calls.filter((c) => c === 'servergroupaddclient').length, tries);
    }
  });

  it('a channel group: no negated/skip sent, nobody held it', async () => {
    const ts = new FakeTs();
    const [o] = await restoreGroups(ts, fakePrisma(), 1, 1, snap, [{ kind: 'channelGroup', id: 9 }], { members: true });
    assert.equal(o.status, 'created');
    assert.deepEqual(o.members, { inSnapshot: 0, added: 0, missing: 0, failed: 0, kept: 0 });
    assert.deepEqual([...ts.groups.get(`c${o.newId}`)!.perms.keys()].sort(), [...snap.channelGroups.get(9)!.perms.keys()].sort());
    assert.ok([...ts.groups.get(`c${o.newId}`)!.perms.values()].every((v) => v.endsWith('/0/0')));
  });
});