// Fixtures: real TS6 6.0.0-beta13.1 snapshots of a throwaway server, every key, hash and identity
// replaced with "invented-…". a = baseline; b = after: server group "Fixture New" (11) added,
// "Fixture Gone" (10) deleted, Moderators (9) talk power 42 -> 43 negated and ignore_antiflood
// removed, channel group 9 join power 7 -> 8, channel 3 renamed, moved from parent 2 to the top
// level below channel 4 and its needed talk power 55 -> 56; c = b taken again without a change.
// Every file has its own invented keys, so the server's settings differ between them in the keys only.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { compareSnapshots, decodeSnapshot, parseSnapshotText, readSnapshot, type ParsedSnapshot } from './ts-snapshot.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'snapshots');
const load = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as { version: string; data: string };
const textOf = (name: string) => decodeSnapshot(load(name)).text;
const pack = (text: string) => ({ version: '3', data: zlib.zstdCompressSync(Buffer.from(text)).toString('base64') });

describe('readSnapshot', () => {
  it('reads groups, channels and their permissions', () => {
    const s = readSnapshot(load('a.json'));
    assert.deepEqual([...s.serverGroups.values()].map((g) => g.name), ['Server Admin', 'Normal', 'Guest', 'Fixture Moderators', 'Fixture Gone']);
    assert.deepEqual(s.serverGroups.get(9)!.perms.get('i_client_talk_power'), { value: 42, negated: false, skip: false });
    assert.deepEqual(s.serverGroups.get(9)!.perms.get('b_client_ignore_antiflood'), { value: 1, negated: false, skip: true });
    assert.equal(s.channelGroups.get(9)!.name, 'Fixture Channel Mods');
    const parent = s.channels.get(2)!;
    assert.equal(parent.fields.channel_name, 'Fixture Parent');
    assert.equal(parent.fields.channel_description, 'line one\nline | two');
    assert.equal(parent.fields.channel_flag_password, '1');
    assert.equal(s.channels.get(3)!.pid, 2);
    assert.deepEqual(s.channels.get(3)!.perms.get('i_client_needed_talk_power'), { value: 55, negated: false, skip: false });
  });

  it('never picks up secret fields', () => {
    const s = readSnapshot(load('a.json'));
    for (const c of s.channels.values()) {
      for (const k of Object.keys(c.fields)) assert.ok(!/^channel_password$|salt|unique_identifier|filepath/.test(k), k);
    }
  });

  it('refuses what it cannot read', () => {
    assert.throws(() => readSnapshot({ version: '3' }), /version and data are missing/);
    assert.throws(() => readSnapshot({ version: '4', data: load('a.json').data }), /version 4 is not supported/);
    assert.throws(() => readSnapshot({ ...load('a.json'), salt: 'x' }), /password/);
    const a = load('a.json');
    assert.throws(() => readSnapshot({ version: '3', data: a.data.slice(0, a.data.length / 2) }), /cannot be unpacked/);
    assert.throws(() => readSnapshot({ version: '3', data: 'bm90IHpzdGQ=' }), /cannot be unpacked/);
    // unpacks, but the sections are not there
    assert.throws(() => readSnapshot(pack('virtualserver_name=x')), /unknown layout/);
    const cut = textOf('a.json');
    assert.throws(() => readSnapshot(pack(cut.slice(0, cut.indexOf('channel_groups')))), /unknown layout.*channel_groups/);
  });

  it('ignores unknown fields and permissions of channels that are gone', () => {
    const text = textOf('a.json')
      .replace('channel_name=Fixture\\sOther', 'channel_name=Fixture\\sOther channel_future_field=1')
      .replace('channel_flat ', 'channel_flat id1=999 id2=0 permid=i_icon_id permvalue=1 permskip=0 permnegated=0|');
    const s = parseSnapshotText(text);
    assert.equal(s.channels.get(4)!.fields.channel_future_field, undefined);
    assert.equal(s.channels.has(999), false);
    assert.equal(compareSnapshots(readSnapshot(load('a.json')), s).objects.length, 0);
  });
});

/** Another state of the same server; every fixture file has its own invented unique id. */
const later = (file: string): ParsedSnapshot => ({ ...readSnapshot(load(file)), uid: readSnapshot(load('a.json')).uid });

describe('compareSnapshots', () => {
  it('shows exactly the known changes (positive control)', () => {
    const r = compareSnapshots(readSnapshot(load('a.json')), later('b.json'));
    const summary = r.objects.map((o) => `${o.kind}:${o.id}:${o.status}`);
    // Nothing else: channel 4, now with channel 3 sorted below it, did not change itself.
    assert.deepEqual(summary, ['server:0:changed', 'serverGroup:9:changed', 'serverGroup:10:removed', 'serverGroup:11:added', 'channelGroup:9:changed', 'channel:3:changed']);

    const mods = r.objects.find((o) => o.kind === 'serverGroup' && o.id === 9)!;
    assert.deepEqual(mods.fields, []);
    assert.deepEqual(mods.perms, [
      { perm: 'b_client_ignore_antiflood', before: { value: 1, negated: false, skip: true }, after: null },
      { perm: 'i_client_talk_power', before: { value: 42, negated: false, skip: false }, after: { value: 43, negated: true, skip: false } },
    ]);
    const gone = r.objects.find((o) => o.id === 10 && o.kind === 'serverGroup')!;
    assert.equal(gone.name, 'Fixture Gone');
    assert.deepEqual(gone.fields, [{ field: 'name', before: 'Fixture Gone', after: null }]);
    assert.ok(gone.perms.every((p) => p.after === null) && gone.perms.some((p) => p.perm === 'i_icon_id'));
    assert.ok(r.objects.find((o) => o.id === 11 && o.kind === 'serverGroup')!.perms.every((p) => p.before === null));

    const cg = r.objects.find((o) => o.kind === 'channelGroup')!;
    assert.deepEqual(cg.perms, [{ perm: 'i_channel_needed_join_power', before: { value: 7, negated: false, skip: false }, after: { value: 8, negated: false, skip: false } }]);

    const moved = r.objects.find((o) => o.kind === 'channel' && o.id === 3)!;
    assert.equal(moved.name, 'Fixture Child Renamed');
    assert.deepEqual(moved.fields, [
      { field: 'parent', before: 'Fixture Parent (#2)', after: '' },
      { field: 'below', before: '', after: 'Fixture Other (#4)' },
      { field: 'channel_name', before: 'Fixture Child', after: 'Fixture Child Renamed' },
    ]);
    assert.deepEqual(moved.perms.map((p) => [p.perm, p.before?.value, p.after?.value]), [['i_client_needed_talk_power', 55, 56]]);
    assert.deepEqual(r.counts.serverGroup, { added: 1, removed: 1, changed: 1, unchanged: 3 });
  });

  it('is empty for two snapshots without a change, both ways round (negative control)', () => {
    const b = later('b.json');
    const c = later('c.json');
    const other = (r: ReturnType<typeof compareSnapshots>) => r.objects.filter((o) => o.kind !== 'server');
    assert.deepEqual(other(compareSnapshots(b, c)), []);
    assert.deepEqual(other(compareSnapshots(c, b)), []);
    assert.deepEqual(compareSnapshots(b, b).objects, []);
    assert.deepEqual(compareSnapshots(b, b).counts.channel, { added: 0, removed: 0, changed: 0, unchanged: b.channels.size });
  });

  it('swapping the sides swaps added and removed', () => {
    const r = compareSnapshots(later('b.json'), readSnapshot(load('a.json')));
    assert.equal(r.objects.find((o) => o.kind === 'serverGroup' && o.id === 10)!.status, 'added');
    assert.equal(r.objects.find((o) => o.kind === 'serverGroup' && o.id === 11)!.status, 'removed');
  });

  it('does not depend on the order of records', () => {
    const text = textOf('a.json');
    // Swap two channel rows: same channels, different order in the file.
    const rows = text.split('|');
    const i = rows.findIndex((r) => r.startsWith('channel_id=2 '));
    const j = rows.findIndex((r) => r.startsWith('channel_id=4 '));
    [rows[i], rows[j]] = [rows[j], rows[i]];
    assert.deepEqual(compareSnapshots(readSnapshot(load('a.json')), parseSnapshotText(rows.join('|'))).objects, []);
  });

  it('renaming a channel does not report the channel sorted below it', () => {
    const a = readSnapshot(load('a.json'));
    const renamed = parseSnapshotText(textOf('a.json').replace('channel_name=Fixture\\sParent', 'channel_name=Fixture\\sParent\\s2'));
    const r = compareSnapshots(a, renamed);
    assert.deepEqual(r.objects.map((o) => o.id), [2]);
  });
});

// Clients 5 to 7 with memberships and permissions, in the form beta15 writes them: an owner's id
// stands only in the first record of its run.
const PERM = (id: string, v: number) => `permid=${id} permvalue=${v} permskip=0 permnegated=0`;
interface Extra { clients?: string[]; server?: string; channelGroups?: string; clientFlat?: string; channelClientFlat?: string }
function withClients(e: Extra) {
  // The fixture's members sections are empty: first the server groups', then the channel groups'.
  const parts = textOf('a.json').split('end_groups|end_relations');
  assert.equal(parts.length, 3);
  const members = (rows?: string) => (rows ? `end_groups|${rows}|end_relations` : 'end_groups|end_relations');
  const text = [parts[0], members(e.server), parts[1], members(e.channelGroups), parts[2]].join('')
    .replace('|client_flat end_flat', () => `|client_flat ${e.clientFlat ?? ''}|end_flat`)
    .replace('|channel_client_flat end_flat', () => `|channel_client_flat ${e.channelClientFlat ?? ''}|end_flat`);
  const rows = (e.clients ?? ['5:uid-five=:Fünf', '6:uid-six=:Six', '7:uid-seven=:Seven']).map((c) => {
    const [id, uid, name] = c.split(':');
    return `client_id=${id} client_unique_id=${uid} client_nickname=${name} client_description`;
  });
  return parseSnapshotText(text.replace('|end_clients', () => `|${rows.join('|')}|end_clients`));
}

describe('compareSnapshots: server settings', () => {
  const set = (from: string, to: string) => parseSnapshotText(textOf('a.json').replace(from, () => to));
  const server = (r: ReturnType<typeof compareSnapshots>) => r.objects.find((o) => o.kind === 'server');
  const a = readSnapshot(load('a.json'));

  it('shows settings with their values and default groups by name', () => {
    const after = set('virtualserver_maxclients=32', 'virtualserver_maxclients=64');
    after.server.virtualserver_default_server_group = '9';
    const r = compareSnapshots(a, after);
    assert.equal(r.objects.length, 1);
    assert.deepEqual(server(r)!.fields, [
      { field: 'virtualserver_maxclients', before: '32', after: '64' },
      { field: 'virtualserver_default_server_group', before: 'Guest (#8)', after: 'Fixture Moderators (#9)' },
    ]);
    assert.deepEqual(r.counts.server, { added: 0, removed: 0, changed: 1, unchanged: 0 });
  });

  it('says of a key, a hash or an unknown field only that it changed', () => {
    const r = compareSnapshots(a, later('b.json'));
    assert.deepEqual(server(r)!.fields, ['filebase', 'keypair', 'protocol_verify_keypair', 'unique_identifier', 'webrtc_certificate', 'webrtc_private_key']
      .map((f) => ({ field: `virtualserver_${f}`, before: null, after: null, hidden: true })));
    assert.doesNotMatch(JSON.stringify(r), /invented-/);

    const changed = set('virtualserver_password ', 'virtualserver_password=new-hash virtualserver_future_token=tok-1 ');
    assert.deepEqual(server(compareSnapshots(a, changed))!.fields.map((f) => [f.field, f.hidden]), [['virtualserver_future_token', true], ['virtualserver_password', true]]);
    assert.doesNotMatch(JSON.stringify([compareSnapshots(a, changed), [...changed.clients], changed.server, changed.serverHidden]), /new-hash|tok-1/);
  });
});

describe('compareSnapshots: members and client permissions', () => {
  const base = withClients({ server: 'iid=0 cldbid=5 gid=9|cldbid=6 gid=9', channelGroups: 'iid=2 cldbid=5 gid=5|cldbid=6 gid=9|iid=4 cldbid=5 gid=9' });
  const five = { cldbid: 5, uid: 'uid-five=', name: 'Fünf' };
  const six = { cldbid: 6, uid: 'uid-six=', name: 'Six' };
  const seven = { cldbid: 7, uid: 'uid-seven=', name: 'Seven' };

  it('reads the rows of a run that leave out the owner id', () => {
    assert.deepEqual(base.serverGroupMembers.get(9), [5, 6]);
    assert.deepEqual([...base.channelGroupMembers].map(([cid, m]) => [cid, [...m]]), [[2, [[5, 5], [6, 9]]], [4, [[5, 9]]]]);
    assert.deepEqual(compareSnapshots(base, base).objects, []);
  });

  it('lists members added and removed per server group', () => {
    const r = compareSnapshots(base, withClients({ server: 'iid=0 cldbid=6 gid=9|cldbid=7 gid=9', channelGroups: 'iid=2 cldbid=5 gid=5|cldbid=6 gid=9|iid=4 cldbid=5 gid=9' }));
    assert.equal(r.objects.length, 1);
    assert.deepEqual([r.objects[0].kind, r.objects[0].id, r.objects[0].status, r.objects[0].perms], ['serverGroup', 9, 'changed', []]);
    assert.deepEqual(r.objects[0].members, [
      { client: five, before: 'Fixture Moderators (#9)', after: null },
      { client: seven, before: null, after: 'Fixture Moderators (#9)' },
    ]);
  });

  it('matches a member by UID: the same client under a new database id is no difference', () => {
    const again = withClients({ clients: ['50:uid-five=:Fünf', '6:uid-six=:Six'], server: 'iid=0 cldbid=50 gid=9|cldbid=6 gid=9', channelGroups: 'iid=2 cldbid=50 gid=5|cldbid=6 gid=9|iid=4 cldbid=50 gid=9' });
    assert.deepEqual(compareSnapshots(base, again).objects, []);
  });

  it('marks a member only one side knows: a deleted or new client did not leave or join', () => {
    const r = compareSnapshots(
      withClients({ server: 'iid=0 cldbid=5 gid=9|cldbid=6 gid=9' }),
      withClients({ clients: ['6:uid-six=:Six', '8:uid-eight=:Eight'], server: 'iid=0 cldbid=8 gid=9' }),
    );
    assert.deepEqual(r.objects.find((o) => o.kind === 'serverGroup' && o.id === 9)!.members.map((m) => [m.client.name, m.onlyIn]),
      [['Eight', 'after'], ['Fünf', 'before'], ['Six', undefined]]);
  });

  it('lists channel group members per channel', () => {
    const r = compareSnapshots(base, withClients({ server: 'iid=0 cldbid=5 gid=9|cldbid=6 gid=9', channelGroups: 'iid=2 cldbid=5 gid=9|iid=4 cldbid=5 gid=9|cldbid=7 gid=5' }));
    assert.deepEqual(r.objects.map((o) => [o.kind, o.id, o.status, o.members]), [
      ['channel', 2, 'changed', [
        { client: five, before: 'Channel Admin (#5)', after: 'Fixture Channel Mods (#9)' },
        { client: six, before: 'Fixture Channel Mods (#9)', after: null },
      ]],
      ['channel', 4, 'changed', [{ client: seven, before: null, after: 'Channel Admin (#5)' }]],
    ]);
    assert.equal(r.channelGroupMembersOnlyIn, undefined);
  });

  it('does not show channel group members as deleted when one side has none at all', () => {
    const none = withClients({ server: 'iid=0 cldbid=5 gid=9|cldbid=6 gid=9' });
    assert.deepEqual(compareSnapshots(base, none), { ...compareSnapshots(none, none), channelGroupMembersOnlyIn: { side: 'before', count: 3 } });
    assert.deepEqual(compareSnapshots(none, base).channelGroupMembersOnlyIn, { side: 'after', count: 3 });
  });

  it('compares client permissions by UID and lists clients only one side knows apart', () => {
    const before = withClients({ clientFlat: `id1=5 id2=0 ${PERM('i_client_talk_power', 10)}|${PERM('b_client_ignore_antiflood', 1)}|id1=6 id2=0 ${PERM('i_client_talk_power', 20)}` });
    // Six took database id 5; Fünf has the new id 50; Seven is only known afterwards ... under id 3.
    const after = withClients({
      clients: ['50:uid-five=:Fünf', '5:uid-six=:Six', '3:uid-new=:New'],
      clientFlat: `id1=3 id2=0 ${PERM('i_icon_id', 1)}|id1=5 id2=0 ${PERM('i_client_talk_power', 20)}|id1=50 id2=0 ${PERM('i_client_talk_power', 11)}`,
    });
    const r = compareSnapshots(before, after);
    assert.deepEqual(r.objects.map((o) => [o.kind, o.id, o.client?.uid, o.status, o.perms.map((p) => [p.perm, p.before?.value, p.after?.value])]), [
      ['client', 50, 'uid-five=', 'changed', [['b_client_ignore_antiflood', 1, undefined], ['i_client_talk_power', 10, 11]]],
      ['client', 3, 'uid-new=', 'added', [['i_icon_id', undefined, 1]]],
    ]);
    assert.deepEqual(r.counts.client, { added: 1, removed: 0, changed: 1, unchanged: 1 });
  });

  it('a permission given to a client that both sides know is a change, not a new client', () => {
    const r = compareSnapshots(withClients({}), withClients({ clientFlat: `id1=6 id2=0 ${PERM('i_client_talk_power', 20)}` }));
    assert.deepEqual(r.objects.map((o) => [o.kind, o.status, o.client]), [['client', 'changed', six]]);
    // ... and one of a client the snapshot no longer lists is told by its database id.
    const orphan = compareSnapshots(withClients({}), withClients({ clientFlat: `id1=99 id2=0 ${PERM('i_client_talk_power', 20)}` }));
    assert.deepEqual(orphan.objects.map((o) => [o.kind, o.status, o.client]), [['client', 'added', { cldbid: 99, uid: null, name: '#99' }]]);
  });

  it('compares client permissions in a channel', () => {
    const before = withClients({ channelClientFlat: `id1=2 id2=5 ${PERM('i_client_talk_power', 10)}|id1=2 id2=6 ${PERM('i_client_talk_power', 1)}|id1=999 id2=6 ${PERM('i_client_talk_power', 1)}` });
    const after = withClients({ channelClientFlat: `id1=2 id2=5 ${PERM('i_client_talk_power', 12)}|id1=2 id2=6 ${PERM('i_client_talk_power', 1)}|id1=4 id2=7 ${PERM('i_client_talk_power', 3)}` });
    const r = compareSnapshots(before, after);
    assert.deepEqual(r.objects.map((o) => [o.kind, o.id, o.name, o.client?.name, o.status, o.perms.map((p) => [p.before?.value, p.after?.value])]), [
      ['channelClient', 2, 'Fixture Parent', 'Fünf', 'changed', [[10, 12]]],
      ['channelClient', 4, 'Fixture Other', 'Seven', 'changed', [[undefined, 3]]],
    ]);
    assert.deepEqual(r.counts.channelClient, { added: 0, removed: 0, changed: 2, unchanged: 1 });
  });
});

/** The same server set up somewhere else: every group, channel and client has another id there, and the keys differ. */
function elsewhere(s: ParsedSnapshot): ParsedSnapshot {
  const up = (id: number, by: number) => (id ? id + by : 0);
  const move = <V, W>(m: Map<number, V>, by: number, f: (v: V) => W) => new Map([...m].map(([id, v]) => [id + by, f(v)] as const));
  const G = 100, C = 200, K = 300;
  return {
    ...s, uid: 'another server', serverHidden: { virtualserver_keypair: 'x' },
    serverGroups: move(s.serverGroups, G, (g) => ({ ...g, id: g.id + G })),
    channelGroups: move(s.channelGroups, G, (g) => ({ ...g, id: g.id + G })),
    channels: move(s.channels, C, (c) => ({ ...c, id: c.id + C, pid: up(c.pid, C), order: up(c.order, C), fields: { ...c.fields } })),
    server: { ...s.server, ...Object.fromEntries(['server', 'channel', 'channel_admin'].map((k) => [`virtualserver_default_${k}_group`, String(Number(s.server[`virtualserver_default_${k}_group`]) + G)])) },
    clients: move(s.clients, K, (c) => ({ ...c, cldbid: c.cldbid + K })),
    serverGroupMembers: move(s.serverGroupMembers, G, (m) => m.map((id) => id + K)),
    channelGroupMembers: move(s.channelGroupMembers, C, (m) => move(m, K, (cgid) => cgid + G)),
    clientPerms: move(s.clientPerms, K, (p) => p),
    channelClientPerms: move(s.channelClientPerms, C, (m) => move(m, K, (p) => p)),
  };
}

describe('compareSnapshots: two servers', () => {
  const PEOPLE = ['5:uid-anna:Anna', '6:uid-ben:Ben'];
  const here = withClients({ clients: PEOPLE, server: 'iid=0 cldbid=5 gid=9', channelGroups: 'iid=3 cldbid=6 gid=9', clientFlat: `id1=5 id2=0 ${PERM('i_client_talk_power', 5)}`, channelClientFlat: `id1=3 id2=6 ${PERM('i_client_talk_power', 7)}` });

  it('matches by name and path: the same setup under other ids is no difference, keys are left out', () => {
    const r = compareSnapshots(here, elsewhere(here));
    assert.equal(r.matchedBy, 'name');
    assert.deepEqual(r.objects, []);
    assert.equal(r.counts.channel.unchanged, here.channels.size);
    assert.equal(r.counts.channelClient.unchanged, 1);
    // Told by the caller that these are two servers (one was set up from the other's snapshot: same unique id).
    const clone = { ...elsewhere(here), uid: here.uid };
    assert.deepEqual(compareSnapshots(here, clone, true).objects, []);
    // Control: by id nothing would fit.
    assert.equal(compareSnapshots(here, clone).matchedBy, 'id');
    assert.ok(compareSnapshots(here, clone).objects.length > 10);
  });

  it('shows what differs, with both ids; renamed or moved is on one side only', () => {
    const there = elsewhere(here);
    there.serverGroups.get(109)!.perms = new Map([...there.serverGroups.get(109)!.perms, ['i_client_talk_power', { value: 50, negated: false, skip: false }]]);
    there.serverGroups.get(110)!.name = 'Renamed';
    there.serverGroupMembers.set(109, [306]);
    there.channels.get(203)!.pid = 0; // out of its parent
    there.channelGroupMembers.clear();
    there.channelGroupMembers.set(204, new Map([[306, 109]]));
    there.server.virtualserver_default_server_group = '101';
    // Database id 77 has no client entry on either side: two people, so neither one hides the other.
    const orphans = (s: ParsedSnapshot, gid: number) => ({ ...s, serverGroupMembers: new Map([...s.serverGroupMembers, [gid, [77]]]) });
    assert.deepEqual(compareSnapshots(orphans(here, 7), orphans(there, 107)).objects.filter((o) => o.name === here.serverGroups.get(7)!.name).map((o) => o.members.length), [2]);
    const r = compareSnapshots(here, there);
    const mods = r.objects.find((o) => o.kind === 'serverGroup' && o.status === 'changed')!;
    assert.deepEqual([mods.idBefore, mods.id, mods.name], [9, 109, 'Fixture Moderators']);
    assert.deepEqual(mods.perms.map((p) => [p.perm, p.before?.value, p.after?.value]), [['i_client_talk_power', 42, 50]]);
    assert.deepEqual(mods.members.map((m) => [m.client.name, m.before, m.after]), [['Anna', 'Fixture Moderators (#9)', null], ['Ben', null, 'Fixture Moderators (#109)']]);
    assert.deepEqual(r.objects.filter((o) => o.kind === 'serverGroup' && o.status !== 'changed').map((o) => [o.status, o.id, o.name]).sort(), [['added', 110, 'Renamed'], ['removed', 10, 'Fixture Gone']]);
    const channels = r.objects.filter((o) => o.kind === 'channel').map((o) => [o.status, o.id, o.name]);
    assert.ok(channels.some((c) => c.join() === 'removed,3,Fixture Parent / Fixture Child'));
    assert.ok(channels.some((c) => c.join() === 'added,203,Fixture Child'));
    const server = r.objects.find((o) => o.kind === 'server')!;
    assert.deepEqual(server.fields.map((f) => f.field), ['virtualserver_default_server_group'], 'the default group is compared by its name');
  });
});
