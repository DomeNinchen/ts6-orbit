import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '../generated/prisma/client.js';
import { errorHandler, TSApiError } from '../middleware/error-handler.js';
import { changeLogMiddleware } from '../middleware/change-log.js';
import { migrationNames } from '../db-migrate.js';
import { listChangeLog } from '../utils/change-log.js';
import { pruneBulkUndo, releaseCutOffUndos } from '../utils/bulk-undo.js';
import { clientRoutes } from './clients.routes.js';
import { bulkUndoRoutes } from './bulk-undo.routes.js';
import { serverRoutes } from './servers.routes.js';

// Taking a bulk action back (R9 stage 4) through the real routes, change log and database. TeamSpeak is
// a small stand-in that answers the way 6.0.0-beta15 was measured to (error codes, ban ids, clid, texts).

interface Client { clid: number; cid: number; cldbid: number; type?: number; groups?: string }
let clients: Client[];
let channels: number[];
let bans: number[];
let descriptions: Record<number, string>;
let nextBan = 100;
let offline = false;
/** Runs between reading the ban list and answering it. */
let afterBanlist: () => Promise<void> | void;
const ts = {
  execute: async (_sid: number, command: string, p: any = {}): Promise<unknown> => {
    if (offline) throw new TSApiError(-1, 'connect ECONNREFUSED');
    const client = clients.find((c) => c.clid === Number(p.clid));
    const ban = () => { const banid = nextBan++; bans.push(banid); return { banid: String(banid) }; };
    switch (command) {
      case 'clientlist': return clients.map((c) => ({
        clid: String(c.clid), cid: String(c.cid), client_database_id: String(c.cldbid), client_nickname: `N${c.cldbid}`,
        client_type: String(c.type ?? 0), client_servergroups: c.groups ?? '8',
      }));
      case 'channellist': return channels.map((cid) => ({ cid: String(cid) }));
      case 'banlist': {
        const list = bans.map((banid) => ({ banid: String(banid) }));
        await afterBanlist();
        return list;
      }
      case 'clientmove':
        if (!client) throw new TSApiError(512, 'invalid clientID');
        client.cid = Number(p.cid);
        return { status: { code: 0 } };
      case 'banclient':
        clients = clients.filter((c) => c !== client);
        return [ban(), ban()];
      case 'banadd': return [ban()];
      case 'bandel':
        if (!bans.includes(Number(p.banid))) throw new TSApiError(3328, 'invalid ban id');
        bans = bans.filter((b) => b !== Number(p.banid));
        return { status: { code: 0 } };
      case 'clientdbinfo':
        if (!(p.cldbid in descriptions)) throw new TSApiError(512, 'invalid clientID');
        return [{ client_database_id: String(p.cldbid), client_nickname: `N${p.cldbid}`, client_unique_identifier: `U${p.cldbid}=`, client_lastip: '10.0.0.1', client_description: descriptions[p.cldbid] }];
      case 'clientedit': descriptions[client!.cldbid] = String(p.client_description).replace(/[\n\t]/g, ''); return { status: { code: 0 } };
      case 'clientdbedit': descriptions[p.cldbid] = p.client_description; return { status: { code: 0 } };
      default: throw new Error(`unexpected command ${command}`);
    }
  },
  executePost: (sid: number, command: string, p: any) => ts.execute(sid, command, p),
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-bulk-undo-'));
const dbFile = path.join(dir, 'ts6webui.db');
{
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE _prisma_migrations (migration_name TEXT, finished_at TEXT, rolled_back_at TEXT)');
  for (const m of migrationNames()) db.exec(fs.readFileSync(path.resolve('prisma/migrations', m, 'migration.sql'), 'utf8'));
  db.exec("INSERT INTO TsServerConfig (id, name, host, webqueryPort, updatedAt) VALUES (1, 'Test', '127.0.0.1', 10080, '2026-01-01')");
  db.close();
}
const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbFile}` }) });

const admin = { id: 1, username: 'boss', role: 'admin' };
const mod = { id: 2, username: 'mod', role: 'moderator' };
const otherMod = { id: 3, username: 'mod2', role: 'moderator' };
const viewer = { id: 4, username: 'view', role: 'viewer' };
let user: { id: number; username: string; role: string };

const app = express();
app.use(express.json());
app.locals.prisma = prisma;
app.locals.connectionPool = { getClient: () => ts };
app.locals.serverLifecycle = { updated: async () => {}, deleted: async () => {} };
app.use((req, _res, next) => { (req as any).user = user; next(); });
app.use('/api', changeLogMiddleware);
app.use('/api/servers/:configId/vs/:sid/clients', clientRoutes);
app.use('/api/servers/:configId/vs/:sid/bulk-undo', bulkUndoRoutes);
app.use('/api/servers', serverRoutes);
app.use(errorHandler);
const server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const root = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/servers`;
after(async () => {
  server.close();
  await prisma.$disconnect();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function call(as: typeof user, method: string, url: string, body?: object, sid = 1, configId = 1) {
  user = as;
  const res = await fetch(`${root}/${configId}/vs/${sid}${url}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}
const undo = (as: typeof user, id: number, body: object = {}, sid = 1) => call(as, 'POST', `/bulk-undo/${id}`, body, sid);
/** "ok", or the reason / message of each target. */
const ends = (r: { body: any }) => r.body.outcomes.map((o: any) => o.reason ?? o.message ?? o.status);

beforeEach(async () => {
  offline = false;
  afterBanlist = () => {};
  clients = [{ clid: 11, cid: 1, cldbid: 501 }, { clid: 12, cid: 2, cldbid: 502 }, { clid: 13, cid: 1, cldbid: 503 }];
  channels = [1, 2, 9];
  bans = [];
  descriptions = { 501: 'old 1', 502: '', 503: 'old 3' };
  await prisma.bulkUndo.deleteMany();
  await prisma.protectedServerGroup.deleteMany();
});
const cidOf = (cldbid: number) => clients.find((c) => c.cldbid === cldbid)?.cid;

test('move: everyone goes back to the own channel; the preview changes nothing; only once', async () => {
  const moved = await call(admin, 'POST', '/clients/bulk/move', { clids: [11, 12, 13, 99], cid: 9 });
  assert.deepEqual(ends(moved), ['ok', 'ok', 'ok', 'not-connected']);
  assert.deepEqual(clients.map((c) => c.cid), [9, 9, 9], 'positive control: they were moved');
  const left = Date.parse(moved.body.undoExpiresAt) - Date.now();
  assert.ok(left > 23.9 * 3600_000 && left <= 24 * 3600_000);

  const preview = await undo(admin, moved.body.undoId, { dryRun: true });
  assert.equal(preview.body.dryRun, true);
  assert.deepEqual(ends(preview), ['ok', 'ok', 'ok'], 'only the targets that went through');
  assert.deepEqual(clients.map((c) => c.cid), [9, 9, 9]);

  assert.deepEqual(ends(await undo(admin, moved.body.undoId)), ['ok', 'ok', 'ok']);
  assert.deepEqual(clients.map((c) => c.cid), [1, 2, 1]);
  const again = await undo(admin, moved.body.undoId);
  assert.deepEqual([again.status, again.body.code, again.body.details], [409, 'UNDO_DONE', 'boss']);
  assert.equal((await undo(admin, moved.body.undoId, { dryRun: true })).status, 409);
});

test('move: a client that is elsewhere, gone, protected or has no old channel is skipped with the reason', async () => {
  clients.push({ clid: 14, cid: 2, cldbid: 504 }, { clid: 15, cid: 1, cldbid: 505 }, { clid: 1, cid: 1, cldbid: 7, type: 1 }, { clid: 2, cid: 1, cldbid: 7, type: 1 });
  const { body } = await call(mod, 'POST', '/clients/bulk/move', { clids: [11, 12, 13, 14, 15, 1], cid: 9 });
  clients.find((c) => c.clid === 11)!.cid = 1; // moved on by hand
  clients = clients.filter((c) => c.clid !== 12); // left
  clients.find((c) => c.clid === 13)!.clid = 77; // reconnected, back in channel 9
  channels = [1, 9]; // channel 2 was deleted: 14 has nowhere to go
  clients.find((c) => c.clid === 15)!.groups = '6';
  await prisma.protectedServerGroup.create({ data: { serverConfigId: 1, sid: 1, sgid: 6 } });
  // The moved query client is gone; another one of the same login in channel 9 is not taken for it.
  clients = clients.filter((c) => c.clid !== 1);
  clients.find((c) => c.clid === 2)!.cid = 9;
  assert.deepEqual(ends(await undo(mod, body.undoId)), ['changed', 'not-connected', 'ok', 'not-found', 'protected', 'not-connected']);
  assert.deepEqual([501, 503, 504, 505, 7].map(cidOf), [1, 1, 9, 9, 9]);
});

test('move: after a server restart the clients are found again although their new clids belonged to others', async () => {
  const { body } = await call(admin, 'POST', '/clients/bulk/move', { clids: [11, 12], cid: 9 });
  [clients[0].clid, clients[1].clid] = [12, 11];
  assert.deepEqual(ends(await undo(admin, body.undoId)), ['ok', 'ok']);
  assert.deepEqual([501, 502].map(cidOf), [1, 2]);
});

test('move: another connection of the same user is never taken for the one that was moved', async () => {
  clients.push({ clid: 30, cid: 9, cldbid: 501 }); // the phone of 501, in channel 9 from the start
  const two = (await call(admin, 'POST', '/clients/bulk/move', { clids: [11], cid: 9 })).body;
  clients = clients.filter((c) => c.clid !== 11);
  assert.deepEqual(ends(await undo(admin, two.undoId)), ['not-connected']);

  const later = (await call(admin, 'POST', '/clients/bulk/move', { clids: [12], cid: 9 })).body;
  clients.find((c) => c.clid === 12)!.clid = 40; // reconnected, and a second connection came after the move
  clients.push({ clid: 41, cid: 9, cldbid: 502 });
  assert.deepEqual(ends(await undo(admin, later.undoId)), ['not-connected']);
  assert.ok(clients.filter((c) => c.cldbid !== 503).every((c) => c.cid === 9), 'nobody was moved');
});

test('ban: exactly the bans the action made go; one deleted by hand is no error', async () => {
  bans = [50];
  const { body } = await call(mod, 'POST', '/clients/bulk/ban', { clids: [11, 12], time: 600 });
  assert.equal(bans.length, 5);
  const [a1, , b1, b2] = bans.slice(1);
  bans = bans.filter((b) => b !== a1 && b !== b1 && b !== b2); // one of the first client's bans, both of the second's
  assert.deepEqual(ends(await undo(mod, body.undoId, { dryRun: true })), ['ok', 'not-found']);
  assert.equal(bans.length, 2);
  afterBanlist = () => { bans = bans.filter((b) => b !== bans[1]); }; // and the last one between the look and the deletion
  assert.deepEqual(ends(await undo(mod, body.undoId)), ['ok', 'not-found']);
  assert.deepEqual(bans, [50]);
});

test('client database: one line per profile, all its bans go', async () => {
  const { body } = await call(admin, 'POST', '/clients/database/ban', { cldbids: [501, 503, 999], targets: ['uid', 'ip'] });
  assert.equal(bans.length, 4);
  assert.equal((await undo({ ...admin, role: 'moderator' }, body.undoId)).body.code, 'ROLE_FORBIDDEN', 'the right of this action, not that of the other ban');
  const done = await undo(admin, body.undoId);
  assert.deepEqual(done.body.outcomes.map((o: any) => [o.id, o.name, o.status]), [[501, 'N501', 'ok'], [503, 'N503', 'ok']]);
  assert.deepEqual(bans, []);
});

test('client database: when the server stops answering halfway, the bans made so far can be taken back', async () => {
  const before = nextBan;
  const executePost = ts.executePost;
  ts.executePost = (sid, command, p) => { if (nextBan === before + 2) offline = true; return executePost(sid, command, p); };
  const broken = await call(admin, 'POST', '/clients/database/ban', { cldbids: [501, 502, 503], targets: ['uid'] });
  ts.executePost = executePost;
  offline = false;
  assert.equal(broken.status, 502);
  assert.equal(bans.length, 2);
  const [entry] = (await call(admin, 'GET', '/bulk-undo')).body;
  assert.deepEqual(entry.targets, ['N501', 'N502']);
  assert.deepEqual(ends(await undo(admin, entry.id)), ['ok', 'ok']);
  assert.deepEqual(bans, []);
});

test('description: the old text comes back, also for a client that left; a changed text and a deleted profile are left alone', async () => {
  clients.push({ clid: 14, cid: 1, cldbid: 504 });
  descriptions[504] = 'old 4';
  // TeamSpeak drops the line break, so what it stored is not what was sent.
  const { body } = await call(admin, 'POST', '/clients/bulk/describe', { clids: [11, 12, 13, 14], description: 'new\ntext' });
  assert.deepEqual(descriptions, { 501: 'newtext', 502: 'newtext', 503: 'newtext', 504: 'newtext' });
  clients = clients.filter((c) => c.clid !== 12);
  descriptions[503] = 'by hand';
  delete (descriptions as Record<number, string>)[504];
  assert.deepEqual(ends(await undo(admin, body.undoId)), ['ok', 'ok', 'changed', 'not-found']);
  assert.deepEqual(descriptions, { 501: 'old 1', 502: '', 503: 'by hand' });
});

test('nothing is offered for a preview and for an action without a success', async () => {
  for (const [url, body] of [['move', { clids: [11], cid: 9, dryRun: true }], ['move', { clids: [99], cid: 9 }], ['ban', { clids: [99] }]] as const) {
    const r = await call(admin, 'POST', `/clients/bulk/${url}`, body);
    assert.deepEqual([r.status, r.body.undoId], [200, undefined]);
  }
  assert.equal(await prisma.bulkUndo.count(), 0);
});

test('an attempt that takes nothing back leaves the undo open, an unreachable server too', async () => {
  const { body } = await call(admin, 'POST', '/clients/bulk/move', { clids: [11], cid: 9 });
  const described = (await call(admin, 'POST', '/clients/bulk/describe', { clids: [11], description: 'new' })).body;
  const connected = clients;
  offline = true;
  assert.equal((await undo(admin, body.undoId)).status, 502);
  assert.equal((await undo(admin, described.undoId)).status, 502);
  offline = false;
  clients = [];
  assert.deepEqual(ends(await undo(admin, body.undoId)), ['not-connected']);
  clients = connected;
  assert.deepEqual(ends(await undo(admin, body.undoId)), ['ok']);
  assert.equal((await undo(admin, body.undoId)).status, 409);
});

test('pressed twice at once it runs once', async () => {
  const { body } = await call(admin, 'POST', '/clients/bulk/ban', { clids: [11, 12, 13] });
  // Both have read the undo and the ban list before either goes on: only the claim can tell them apart.
  let arrived = 0;
  let go = () => {};
  const bothHere = new Promise<void>((r) => { go = r; });
  afterBanlist = () => { if (++arrived === 2) go(); return bothHere; };
  const both = await Promise.all([undo(admin, body.undoId), undo(admin, body.undoId)]);
  assert.deepEqual(both.map((r) => [r.status, r.body.code]).sort(), [[200, undefined], [409, 'UNDO_RUNNING']]);
  assert.deepEqual(bans, []);
});

test('an undo cut off by a restart can be tried again, a finished one stays finished', async () => {
  const cut = (await call(admin, 'POST', '/clients/bulk/move', { clids: [11, 12], cid: 9 })).body.undoId;
  const done = (await call(admin, 'POST', '/clients/bulk/ban', { clids: [13] })).body.undoId;
  await undo(admin, done);
  await prisma.bulkUndo.update({ where: { id: cut }, data: { undoneBy: 'boss' } }); // as the claim leaves it
  clients[0].cid = 1; // the first one was already taken back
  assert.equal((await undo(admin, cut)).body.code, 'UNDO_RUNNING');
  assert.deepEqual((await call(admin, 'GET', '/bulk-undo')).body.map((e: any) => [e.id, e.undoneBy]), [[done, 'boss'], [cut, null]]);
  await releaseCutOffUndos(prisma);
  assert.deepEqual(ends(await undo(admin, cut)), ['changed', 'ok']);
  assert.equal((await undo(admin, done)).body.code, 'UNDO_DONE');
});

test('a connection pointed at another address loses its undos, any other edit keeps them', async () => {
  const { body } = await call(admin, 'POST', '/clients/bulk/ban', { clids: [11] });
  const edit = async (change: object) => {
    user = admin;
    const res = await fetch(`${root}/1`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change) });
    assert.equal(res.status, 200, await res.text());
  };
  await edit({ name: 'Renamed', host: '127.0.0.1' });
  assert.deepEqual(ends(await undo(admin, body.undoId, { dryRun: true })), ['ok']);
  await edit({ host: '127.0.0.2' });
  assert.equal((await undo(admin, body.undoId)).body.code, 'UNDO_NOT_FOUND');
  assert.equal(bans.length, 2, 'the bans with these numbers are left alone');
  await edit({ host: '127.0.0.1' });
});

test('a deleted connection takes its undos along, those of another one stay', async () => {
  await prisma.tsServerConfig.create({ data: { id: 2, name: 'Second', host: '127.0.0.1', apiKey: '' } });
  const kept = (await call(admin, 'POST', '/clients/bulk/ban', { clids: [11] })).body.undoId;
  const gone = (await call(admin, 'POST', '/clients/bulk/ban', { clids: [12] }, 1, 2)).body.undoId;
  user = admin;
  assert.equal((await fetch(`${root}/2`, { method: 'DELETE' })).status, 204);
  assert.deepEqual((await prisma.bulkUndo.findMany({ where: { id: { in: [kept, gone] } } })).map((u) => u.id), [kept]);
});

test('after 24 hours it is refused with the reason, and the pruner deletes only what is over', async () => {
  const old = (await call(admin, 'POST', '/clients/bulk/move', { clids: [11], cid: 9 })).body.undoId;
  const fresh = (await call(admin, 'POST', '/clients/bulk/move', { clids: [12], cid: 9 })).body.undoId;
  await prisma.bulkUndo.update({ where: { id: old }, data: { expiresAt: new Date(Date.now() - 1000) } });
  const refused = await undo(admin, old);
  assert.deepEqual([refused.status, refused.body.code], [410, 'UNDO_EXPIRED']);
  assert.equal(cidOf(501), 9);
  assert.deepEqual((await call(admin, 'GET', '/bulk-undo')).body.map((e: any) => e.id), [fresh]);
  assert.equal(await pruneBulkUndo(prisma), 1);
  assert.deepEqual((await undo(admin, old)).body.code, 'UNDO_NOT_FOUND');
  assert.deepEqual(ends(await undo(admin, fresh)), ['ok']);
});

test('only the user who ran it and admins, with the right of the action, on its own virtual server', async () => {
  const { body } = await call(mod, 'POST', '/clients/bulk/ban', { clids: [11] });
  assert.equal((await undo(viewer, body.undoId)).status, 403);
  assert.deepEqual([(await undo(otherMod, body.undoId)).status, (await undo(otherMod, body.undoId)).body.code], [403, 'UNDO_NOT_YOURS']);
  // The same user after losing the right (now a viewer).
  const demoted = { ...mod, role: 'viewer' };
  assert.deepEqual([(await undo(demoted, body.undoId)).status, (await undo(demoted, body.undoId)).body.code], [403, 'ROLE_FORBIDDEN']);
  assert.deepEqual((await call(demoted, 'GET', '/bulk-undo')).body, []);
  assert.equal((await undo(admin, body.undoId, {}, 2)).status, 404, 'another virtual server');
  assert.equal((await call(admin, 'POST', `/bulk-undo/${body.undoId}`, {}, 1, 2)).status, 404, 'another connection');
  assert.equal(bans.length, 2);
  assert.deepEqual(ends(await undo(admin, body.undoId)), ['ok']);
  assert.deepEqual(bans, []);
});

test('the list holds the caller\'s own actions, newest first, with what became of them', async () => {
  const first = (await call(mod, 'POST', '/clients/bulk/move', { clids: [11, 12], cid: 9 })).body;
  const second = (await call(mod, 'POST', '/clients/bulk/ban', { clids: [13] })).body;
  await call(admin, 'POST', '/clients/bulk/move', { clids: [11], cid: 1 });
  await undo(admin, second.undoId);
  const list = (await call(mod, 'GET', '/bulk-undo')).body;
  assert.deepEqual(list.map((e: any) => [e.id, e.action, e.targets, e.undoneBy, !!e.undoneAt]),
    [[second.undoId, 'ban', ['N503'], 'boss', true], [first.undoId, 'move', ['N501', 'N502'], null, false]]);
  assert.equal(list[1].expiresAt, first.undoExpiresAt);
  assert.deepEqual((await call(mod, 'GET', '/bulk-undo', undefined, 2)).body, []);
});

test('change log: the action links to its undo, the undo has its own entry, and the first one says who took it back', async () => {
  const start = Date.now(); // rows of the tests before may still be on their way into the log
  const { undoId, undoExpiresAt } = (await call(mod, 'POST', '/clients/bulk/ban', { clids: [11] })).body;
  const log = async () => (await listChangeLog(prisma, { range: 'all' }, 1, 50)).entries.filter((e) => Date.parse(e.createdAt) >= start);
  /** The rows are written after the answer is out. */
  const until = async (n: number) => { for (let i = 0; i < 100; i++) { const e = await log(); if (e.length >= n) return e; await new Promise((r) => setTimeout(r, 10)); } throw new Error(`fewer than ${n} entries`); };
  const [action] = await until(1);
  assert.equal(action.changes?.bulk?.undoId, undoId);
  assert.deepEqual(action.undo, { until: undoExpiresAt });

  // A preview leaves no entry; an attempt that took nothing back leaves one, and the undo stays open.
  await undo(admin, undoId, { dryRun: true });
  const made = bans;
  bans = [];
  await undo(admin, undoId);
  assert.deepEqual((await until(2)).map((e) => e.undo), [undefined, { until: undoExpiresAt }]);
  bans = made;

  await undo(admin, undoId);
  const entries = await until(3);
  assert.equal(entries.length, 3);
  assert.deepEqual([entries[0].area, entries[0].targetId, entries[0].username], ['bulk-undo', String(undoId), 'boss']);
  assert.deepEqual([entries[0].changes?.bulk?.ok, entries[0].changes?.bulk?.undoOf?.id, entries[0].changes?.bulk?.undoOf?.action, entries[0].changes?.bulk?.undoOf?.username], [1, undoId, 'ban', 'mod']);
  assert.deepEqual(entries[2].undo, { undoneAt: entries[0].createdAt, undoneBy: 'boss' });

  // Still there when the undo data is long gone.
  await prisma.bulkUndo.deleteMany();
  assert.deepEqual((await log())[2].undo, { undoneAt: entries[0].createdAt, undoneBy: 'boss' });
});
