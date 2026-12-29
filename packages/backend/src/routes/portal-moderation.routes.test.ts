// The portal functions "Report" and "Own warnings" (#706) through the real app, with a real SQLite database and a
// stand-in for TeamSpeak.
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { MODERATION_LIMITS, portalDefaults } from '@ts6/common';
import { PrismaClient } from '../generated/prisma/client.js';
import { config } from '../config.js';
import { TSApiError } from '../middleware/error-handler.js';
import { signPortalAccess } from '../utils/portal-auth.js';
import { freshDatabase } from './bot-routes.test-helpers.js';
import { portalReportLimiter } from './portal-moderation.routes.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-reports-'));
process.env.MUSIC_DIR ??= dir;
const { createApp } = await import('../app.js');
const dbFile = path.join(dir, 'ts6webui.db');
freshDatabase(dbFile).close();
const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbFile}` }) });
await prisma.user.create({ data: { id: 1, username: 'testadmin', displayName: 'testadmin', role: 'admin', passwordHash: 'x' } });
for (const [id, uid, sid] of [[1, 'anna=', 1], [2, 'ben=', 1], [3, 'anna=', 2]] as const) await prisma.portalUser.create({ data: { id, serverConfigId: 1, sid, uid, cldbid: 4 + id, nickname: `N${id}` } });

const offline: Record<string, string> = { 'gone=': 'Gone', 'other=': 'Other' };
let online: Array<[string, string, string?]>;
const ts = {
  async execute(_sid: number, cmd: string, p: any): Promise<any> {
    if (cmd === 'servergroupsbyclientid') return [{ sgid: '6', name: 'Guest' }];
    if (cmd === 'clientlist') return online.map(([uid, nickname, type = '0'], i) => ({ clid: String(10 + i), client_type: type, client_unique_identifier: uid, client_nickname: nickname }));
    if (cmd === 'clientgetdbidfromuid') {
      if (!offline[p.cluid]) throw new TSApiError(512, 'invalid clientID');
      return [{ cldbid: String(50 + Object.keys(offline).indexOf(p.cluid)) }];
    }
    if (cmd === 'clientdbinfo') return [{ client_nickname: Object.values(offline)[p.cldbid - 50] }];
    return [];
  },
  async executePost(): Promise<any> { return []; },
  async executeJsonBody(): Promise<any> { return []; },
};
const pool: any = { tryGetClient: () => ts, getClient: () => ts, getBotClient: () => ts };
const app = createApp();
Object.assign(app.locals, { prisma, connectionPool: pool, voiceBotManager: { ownIdentityUids: () => new Set(['radio=']) } });
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
after(async () => { server.close(); await prisma.$disconnect(); fs.rmSync(dir, { recursive: true, force: true }); });

async function settings(features: object = { reports: { enabled: true, groups: [] }, warnings: { enabled: true, groups: [] } }) {
  const value = JSON.stringify({ ...portalDefaults(), enabled: true, features });
  for (const sid of [1, 2]) await prisma.portalSettings.upsert({ where: { serverConfigId_sid: { serverConfigId: 1, sid } }, create: { serverConfigId: 1, sid, settings: value }, update: { settings: value } });
}
beforeEach(async () => {
  online = [['ben=', 'Ben'], ['anna=', 'Anna'], ['joe=', 'Joe'], ['joe=', 'Joe1'], ['radio=', 'Radio'], ['query=', 'Query', '1']];
  await prisma.moderationCase.deleteMany();
  (portalReportLimiter as any).hits.clear();
  await settings();
});

async function request(url: string, method: string, token: string, body?: unknown) {
  const res = await fetch(api + url, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, text };
}
/** Portal user 1 (anna=) and 2 (ben=) on virtual server 1, 3 (anna=) on virtual server 2. */
const portal = (method: string, url: string, body?: unknown, user = 1) => request(`/portal${url}`, method, signPortalAccess({ id: user, serverConfigId: 1, sid: user === 3 ? 2 : 1 }), body);
const ADMIN = jwt.sign({ id: 1, username: 'testadmin', role: 'admin' }, config.jwtSecret, { algorithm: 'HS256' });
const team = (method: string, url: string, body?: unknown) => request(`/servers/1/vs/1/moderation${url}`, method, ADMIN, body);
const report = async (uid: string, text = 'Insults', user = 1) => { const r = await portal('POST', '/reports', { uid, text }, user); return r.json?.code ?? r.status; };
const mine = async (user = 1) => (await portal('GET', '/reports', undefined, user)).json;

test('a report becomes a case, and whoever wrote it learns only whether it is done', async () => {
  assert.deepEqual((await mine()).people, [{ uid: 'ben=', nickname: 'Ben' }, { uid: 'joe=', nickname: 'Joe1' }], 'everybody once, without oneself, the own music bots and query logins');
  assert.equal(await report('joe=', '  Insults\neverybody '), 204);
  const [c] = (await team('GET', '/cases')).json.items;
  assert.deepEqual([c.clientUid, c.source, c.status, c.title], ['joe=', 'portal', 'open', 'Insults everybody']);
  assert.deepEqual((await team('GET', `/cases/${c.id}`)).json.reports.map((r: any) => [r.reporterUid, r.reporterName, r.text]), [['anna=', 'N1', 'Insults\neverybody']]);

  const seen = await portal('GET', '/reports');
  assert.deepEqual([seen.json.left, seen.json.reports.map((r: any) => [r.targetName, r.text, r.done])], [4, [['Joe1', 'Insults\neverybody', false]]]);
  await team('POST', `/cases/${c.id}/notes`, { text: 'secret note' });
  await team('POST', `/cases/${c.id}/close`, { closingNote: 'secret end' });
  const after = await portal('GET', '/reports');
  assert.equal(after.json.reports[0].done, true);
  assert.ok(!/secret|testadmin/.test(after.text), after.text);
  assert.deepEqual([(await mine(2)).reports, (await mine(3)).reports], [[], []], 'nobody else sees it, not even the same identity on another virtual server');
});

test('a second reporter lands in the same case, and does not learn that there is one', async () => {
  await report('joe=');
  online = [['joe=', 'Joe renamed']];
  assert.equal(await report('joe=', 'Me too', 2), 204);
  assert.equal(await prisma.moderationCase.count(), 1);
  assert.deepEqual((await mine(2)).reports.map((r: any) => [r.targetName, r.text]), [['Joe renamed', 'Me too']], 'the name as it was then, not the one of the case');
});

test('who can be reported: somebody online, or known by the unique ID', async () => {
  assert.equal(await report(' gone= '), 204);
  assert.equal((await mine()).reports[0].targetName, 'Gone');
  assert.equal(await report('nobody='), 'REPORT_NO_CLIENT');
  for (const uid of ['', 'no uid!', undefined, 5]) assert.equal(await report(uid as string), 'REPORT_NO_CLIENT', String(uid));
  assert.equal(await report('anna='), 'SELF_REPORT');
  assert.equal(await report('gone='), 'REPORT_KNOWN', 'while the team is still on it');
  for (const text of ['', '  ', 'x'.repeat(MODERATION_LIMITS.reportMax + 1)]) assert.equal(await report('joe=', text), 'REPORT_INVALID');
  assert.equal(await prisma.moderationReport.count(), 1);
});

test('five reports in 24 hours, also when they come at once; a refused one does not count', async () => {
  online = ['a=', 'b=', 'c=', 'd=', 'e=', 'f=', 'g='].map((uid) => [uid, uid]);
  assert.equal(await report('nobody='), 'REPORT_NO_CLIENT');
  const all = await Promise.all(online.map(([uid]) => report(uid)));
  assert.deepEqual([all.filter((r) => r === 204).length, all.filter((r) => r === 'REPORT_LIMIT').length], [5, 2]);
  assert.equal((await mine()).left, 0);
  assert.equal(await report('a=', 'x', 2), 204, 'somebody else still may');
  assert.equal(await report('a=', 'x', 3), 204, 'and it counts per virtual server');
  (portalReportLimiter as any).hits.clear(); // a restart: the stored ones still count
  assert.equal((await mine()).left, 0);
  const oldest = await prisma.moderationReport.findFirst({ where: { reporterUid: 'anna=' } });
  await prisma.moderationReport.update({ where: { id: oldest!.id }, data: { reportedAt: new Date(Date.now() - 86_400_000 - 1000) } });
  assert.equal((await mine()).left, 1);
});

test('a case an admin deletes gives its reporter no new report', async () => {
  await report('joe=');
  const [c] = (await team('GET', '/cases')).json.items;
  assert.equal((await team('DELETE', `/cases/${c.id}`)).status, 204);
  const { left, reports } = await mine();
  assert.deepEqual([left, reports], [4, []]);
});

test('own warnings: reason and expiry, nothing about the team', async () => {
  const warn = (body: object) => prisma.moderationCase.create({ data: { serverConfigId: 1, sid: 1, clientUid: 'anna=', clientNickname: 'Anna', title: 'secret title', createdBy: 'testadmin', warnings: { create: { serverConfigId: 1, sid: 1, clientUid: 'anna=', createdBy: 'testadmin', reason: 'Spam', ...body } as any } } });
  const expiresAt = new Date(Date.now() + 3_600_000), liftedAt = new Date();
  await warn({ expiresAt });
  await warn({ reason: 'Insults', liftedAt, liftedBy: 'testadmin', liftReason: 'secret reason', notice: '{"error":"secret"}' });
  const r = await portal('GET', '/warnings');
  assert.deepEqual(r.json.map((w: any) => [w.reason, w.expiresAt, w.liftedAt]), [['Insults', null, liftedAt.toISOString()], ['Spam', expiresAt.toISOString(), null]]);
  assert.ok(!/secret|testadmin|caseId/.test(r.text), r.text);
  assert.deepEqual([(await portal('GET', '/warnings', undefined, 2)).json, (await portal('GET', '/warnings', undefined, 3)).json], [[], []]);
});

test('each function has its own switch and its own groups', async () => {
  const states = async () => [(await portal('GET', '/reports')).status, (await portal('POST', '/reports', { uid: 'joe=', text: 'x' })).status, (await portal('GET', '/warnings')).status];
  await settings({ reports: { enabled: true, groups: [] } });
  assert.deepEqual(await states(), [200, 204, 404]);
  await settings({ reports: { enabled: true, groups: [77] }, warnings: { enabled: true, groups: [6] } });
  assert.deepEqual(await states(), [403, 403, 200]);
  await settings({});
  assert.deepEqual(await states(), [404, 404, 404], 'off by default');
});
