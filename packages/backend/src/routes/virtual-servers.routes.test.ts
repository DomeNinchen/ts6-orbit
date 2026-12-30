import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { virtualServerRoutes } from './virtual-servers.routes.js';
import { errorHandler, TSApiError } from '../middleware/error-handler.js';
import { readSnapshot } from '../utils/ts-snapshot.js';
import { fakePrisma, serverAnswer } from '../utils/snapshot-restore.test-helpers.js';

// A stand-in for TS6 that answers serverdelete/serverstop/serverlist the way the real server did
// (measured on 6.0.0-beta13.1): running or "online virtual" -> 1035, unknown sid -> 1024.
function fakeTs(status: Map<number, string>) {
  const calls: string[] = [];
  return {
    calls,
    getClient: () => ({
      execute: async (_sid: number, cmd: string, params?: { sid: number }) => {
        calls.push(`${cmd}${params ? ` ${params.sid}` : ''}`);
        if (cmd === 'serverlist') return [...status].map(([id, s]) => ({ virtualserver_id: String(id), virtualserver_status: s }));
        const s = status.get(params!.sid);
        if (s === undefined) throw new TSApiError(1024, 'invalid serverID');
        if (cmd === 'serverstop') { status.set(params!.sid, 'offline'); return {}; }
        if (cmd === 'serverdelete') {
          if (s !== 'offline') throw new TSApiError(1035, 'server got an invalid status for this operation');
          status.delete(params!.sid);
          return {};
        }
        throw new Error(`unexpected ${cmd}`);
      },
    }),
  };
}

// The backup and the clean-up need a database; these tests are about TeamSpeak's side, so they send
// skipBackup and run without prisma (the clean-up then reports its error, the delete stands).
async function withApp(status: Map<number, string>, fn: (del: (sid: string, skipBackup?: boolean) => Promise<{ status: number; code?: string }>, calls: string[]) => Promise<void>) {
  const app = express();
  const ts = fakeTs(status);
  app.locals.connectionPool = ts;
  app.use(express.json());
  app.use((req, _res, next) => { (req as any).user = { id: 1, role: 'admin' }; next(); });
  app.use('/servers/:configId/virtual-servers', virtualServerRoutes);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/servers/1/virtual-servers`;
  try {
    await fn(async (sid, skipBackup = true) => {
      const r = await fetch(`${base}/${sid}`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ skipBackup }) });
      const body = (await r.json()) as { code?: string; deleted?: boolean; backup?: unknown; cleanupError?: string };
      if (r.status === 200) assert.ok(body.deleted && body.backup === null && body.cleanupError, 'deleted, no backup, clean-up error named');
      return { status: r.status, code: body.code };
    }, ts.calls);
  } finally {
    server.close();
  }
}

test('delete: stopped goes, running stays (and is never stopped), virtual is stopped then deleted', async () => {
  const status = new Map([[1, 'online'], [2, 'offline'], [3, 'online virtual']]);
  await withApp(status, async (del, calls) => {
    assert.deepEqual(await del('2'), { status: 200, code: undefined });
    assert.deepEqual(await del('1'), { status: 409, code: 'SERVER_RUNNING' });
    // Refused before the backup: without skipBackup a backup attempt would answer BACKUP_FAILED here (no database).
    assert.deepEqual(await del('1', false), { status: 409, code: 'SERVER_RUNNING' });
    assert.equal(status.get(1), 'online');
    assert.ok(!calls.includes('serverstop 1'), 'a running server is never stopped by a delete');
    assert.deepEqual(await del('3'), { status: 200, code: undefined });
    assert.deepEqual([...status.keys()], [1]);
  });
});

test('delete: unknown sid is 404, a malformed one 400 without asking TeamSpeak', async () => {
  await withApp(new Map([[1, 'online']]), async (del, calls) => {
    assert.deepEqual(await del('9'), { status: 404, code: 'SERVER_NOT_FOUND' });
    for (const bad of ['0', '05', 'abc', '-1']) assert.equal((await del(bad)).status, 400, bad);
    assert.deepEqual(calls, ['serverlist']);
  });
});

test('compare: another virtual server of any connection, matched by name; its own errors name it', async () => {
  const snapshot = JSON.parse(fs.readFileSync(new URL('../utils/__fixtures__/snapshots/a.json', import.meta.url), 'utf8'));
  const asked: string[] = [];
  const app = express();
  app.locals.connectionPool = { getClient: (configId: number) => ({ execute: async (sid: number, cmd: string) => {
    asked.push(`${configId}:${sid} ${cmd}`);
    if (configId === 3) throw new TSApiError(2568, 'insufficient client permissions', 'b_virtualserver_snapshot_create');
    return snapshot;
  } }) };
  app.use(express.json());
  app.use((req, _res, next) => { (req as any).user = { id: 1, role: 'admin' }; next(); });
  app.use('/servers/:configId/virtual-servers', virtualServerRoutes);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const compare = async (against: object) => {
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/servers/1/virtual-servers/1/snapshot/compare`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: { type: 'live' }, against }),
    });
    return { status: r.status, body: await r.json() as any };
  };
  try {
    const other = await compare({ type: 'server', configId: 2, sid: 5 });
    assert.deepEqual([other.status, other.body.matchedBy, other.body.objects], [200, 'name', []]);
    assert.deepEqual(asked.sort(), ['1:1 serversnapshotcreate', '2:5 serversnapshotcreate'], 'both only read');
    // Itself under another type is still the same server.
    assert.equal((await compare({ type: 'server', configId: 1, sid: 1 })).body.matchedBy, 'id');
    const refused = await compare({ type: 'server', configId: 3, sid: 1 });
    assert.deepEqual([refused.status, refused.body], [502, { error: 'The other server could not be read', details: 'insufficient client permissions (b_virtualserver_snapshot_create)', code: 'OTHER_SERVER' }]);
    for (const bad of [{ type: 'server' }, { type: 'server', configId: '2', sid: 5 }, { type: 'server', configId: 2, sid: 0 }]) assert.equal((await compare(bad)).status, 400);
  } finally { server.close(); }
});

test('migrate: from another server or a file, never from itself; nothing starts before every password is decided', async () => {
  const snapshot = JSON.parse(fs.readFileSync(new URL('../utils/__fixtures__/snapshots/a.json', import.meta.url), 'utf8'));
  const parsed = readSnapshot(snapshot);
  const locked = [...parsed.channels.values()].filter((c) => c.fields.channel_flag_password === '1');
  assert.ok(locked.length > 0, 'the fixture has a channel with a password');
  const changing: string[] = [];
  let unreadable = false;
  let hold: Promise<void> | undefined;
  let atWork = () => {};
  const app = express();
  app.locals.prisma = fakePrisma();
  app.locals.connectionPool = { getClient: () => ({ execute: async (_sid: number, cmd: string) => {
    if (cmd === 'serversnapshotcreate') { if (unreadable) throw new Error('gone'); return snapshot; }
    if (/create|add|del|move/.test(cmd)) { atWork(); await hold; changing.push(cmd); return [{ cid: '1', sgid: '1', cgid: '1' }]; }
    return serverAnswer(cmd, 'uid-target') ?? [];
  }, executeJsonBody: async (_sid: number, _cmd: string, body: { permsid: string[] }) => (Array.isArray(body) ? [] : body.permsid).map((permsid) => ({ permsid, permvalue: permsid.startsWith('b_') ? '1' : '100' })) }) };
  app.use(express.json({ limit: '1mb' }));
  app.use((req, res, next) => { (req as any).user = { id: 1, role: 'admin', username: 'admin' }; app.locals.last = res.locals; next(); });
  app.use('/servers/:configId/virtual-servers', virtualServerRoutes);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const post = async (body: object, path = 'migrate') => {
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/servers/1/virtual-servers/1/snapshot/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ skipBackup: true, ...body }),
    });
    return { status: r.status, body: await r.json() as any };
  };
  try {
    const source = { type: 'server', configId: 2, sid: 1 };
    const preview = await post({ source, dryRun: true });
    assert.deepEqual([preview.status, preview.body.dryRun, preview.body.sourceName, preview.body.check.missingRights], [200, true, parsed.server.virtualserver_name, []]);
    assert.equal(app.locals.last.dryRun, true, 'a check is no change');
    const undecided = await post({ source });
    assert.deepEqual([undecided.status, undecided.body.code, undecided.body.details], [400, 'PASSWORDS_UNDECIDED', locked.map((c) => c.fields.channel_name).join(', ')]);
    for (const bad of [{}, { source: { type: 'live' } }, { source: { type: 'server', configId: 1, sid: 1 } }, { source, groups: [{ kind: 'channel', id: 1 }] }, { source, channels: [{ id: 1, noPassword: 'yes' }] }]) assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
    assert.equal(changing.length, 0);
    const done = await post({ source: { type: 'file', snapshot }, channels: locked.map((c) => ({ id: c.id, noPassword: true })) });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const kept = done.body.outcomes.filter((o: any) => o.createdAs !== undefined || !['name-taken', 'already-restored'].includes(o.reason));
    assert.ok(changing.includes('channelcreate') && kept.length > 0 && app.locals.last.bulkOutcomes.length === kept.length, 'what simply stayed is not in the change log');

    unreadable = true;
    assert.deepEqual([(await post({ source, dryRun: true })).status, app.locals.last.dryRun], [502, true], 'a check that fails is no change either');
    unreadable = false;
    let release = () => {};
    hold = new Promise((r) => { release = r; });
    const decided = { source, channels: locked.map((c) => ({ id: c.id, noPassword: true })) };
    const started = new Promise<void>((r) => { atWork = r; });
    const first = post(decided);
    await started;
    assert.deepEqual([(await post(decided)).body.code], ['MIGRATION_RUNNING'], 'one at a time per virtual server');
    const back = { source: { type: 'file', snapshot }, channels: [{ id: locked[0].id }] };
    assert.deepEqual([(await post(back, 'restore')).body.code, (await post(snapshot, 'deploy')).body.code], ['MIGRATION_RUNNING', 'MIGRATION_RUNNING'], 'nor a restore or a snapshot in between');
    assert.equal((await post({ ...back, dryRun: true }, 'restore')).status, 200, 'its preview changes nothing');
    release();
    assert.equal((await first).status, 200);
    assert.equal((await post(decided)).status, 200, 'and the next one may run');
  } finally { server.close(); }
});
