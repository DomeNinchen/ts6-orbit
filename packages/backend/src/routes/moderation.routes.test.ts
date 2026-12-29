import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { formatNoticeDate, MODERATION_SETTINGS_DEFAULTS, moderationSuggestion, RAID_DEFAULTS, renderWarningNotice, type ModerationRule } from '@ts6/common';
import { PrismaClient } from '../generated/prisma/client.js';
import { config } from '../config.js';
import { TSApiError } from '../middleware/error-handler.js';
import { TelegramActions } from '../telegram/actions.js';
import { createReportCase } from '../utils/moderation.js';
import { complaintsProblem, syncComplaints } from '../utils/moderation-complaints.js';
import { pruneModerationHistory } from '../utils/moderation-history.js';
import { moderationPass } from '../utils/moderation-job.js';
import { carryOut } from '../utils/raid-actions.js';
import { loadRoleTable } from '../utils/role-table.js';
import { pruneTempGroups } from '../utils/temporary-groups.js';
import { freshDatabase } from './bot-routes.test-helpers.js';

// Moderation (#703) through the real app: login check, change log, role gates, a real SQLite database and a stand-in for TeamSpeak.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-moderation-'));
process.env.MUSIC_DIR ??= dir;
const { createApp } = await import('../app.js');

const dbFile = path.join(dir, 'ts6webui.db');
freshDatabase(dbFile).close();
const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbFile}` }) });
await prisma.customRole.create({ data: { id: 1, name: 'Reader', permissions: JSON.stringify(['moderation.view']) } as any });
await prisma.customRole.create({ data: { id: 2, name: 'Blind writer', permissions: JSON.stringify(['moderation.manage']) } as any });
await prisma.user.createMany({
  data: [[1, 'testadmin', 'admin'], [3, 'testviewer', 'viewer'], [4, 'testmod', 'moderator'], [5, 'testreader', 'custom:1'], [6, 'farmod', 'moderator'], [7, 'testblind', 'custom:2']]
    .map(([id, username, role]) => ({ id: id as number, username: String(username), displayName: String(username), role: String(role), passwordHash: 'x' })),
});
await prisma.userServerAccess.createMany({ data: [3, 4, 5, 7].map((userId) => ({ userId, serverConfigId: 1, allVirtualServers: true })) });
await loadRoleTable(prisma);

/** Joe (20) is a regular client, Vip (21) is in the protected group 6; group 8 is regular, 9 the default one. */
const people: Record<string, { cldbid: string; nickname: string; clid: string; groups: string[]; cid?: string }> = {
  'joe=': { cldbid: '20', nickname: 'Joe', clid: '5', groups: [] },
  'vip=': { cldbid: '21', nickname: 'Vip', clid: '6', groups: ['6'] },
};
const byDb = (cldbid: unknown) => Object.entries(people).find(([, p]) => p.cldbid === String(cldbid));
let banid = 100;
let liveBans: number[] = [];
/** How giving a group goes wrong: never got there, carried out but the answer is lost, and nothing after it answers either. */
let add: '' | 'unreached' | 'lost' | 'silent' = '';
/** Clients TeamSpeak does not let into this channel. */
let closed: Record<string, string> = {};
/** TeamSpeak's complaints, who is offline, what was sent and carried out, and commands TeamSpeak refuses. */
let complaints: Array<Record<string, string>> = [];
let offline: string[] = [];
let sent: Array<[string, any]> = [];
let refuse: Record<string, number> = {};
/** Commands TeamSpeak carries out without its answer arriving, and virtual servers that must not be asked anything. */
let lost: string[] = [];
let asked: number[] = [];
let serverStatus = 'online';
const ts = {
  async execute(sid: number, cmd: string, p: any = {}): Promise<any> {
    asked.push(sid);
    if (refuse[cmd]) throw new TSApiError(refuse[cmd], 'refused', 'i_needed_power');
    if (['sendtextmessage', 'messageadd', 'clientkick', 'banclient', 'banadd'].includes(cmd)) sent.push([cmd, p]);
    if (lost.includes(cmd)) throw new TSApiError(-1, 'no answer', undefined, 'ECONNABORTED');
    switch (cmd) {
      case 'serverlist': return [{ virtualserver_id: '1', virtualserver_status: serverStatus }, { virtualserver_id: '2', virtualserver_status: 'offline' }];
      case 'complainlist': return complaints;
      case 'complaindel': {
        const left = complaints.filter((c) => c.tcldbid !== String(p.tcldbid) || c.fcldbid !== String(p.fcldbid));
        if (left.length === complaints.length) throw new TSApiError(512, 'invalid clientID');
        complaints = left; return [];
      }
      case 'clientgetnamefromdbid': return p.cldbid.map((id: string) => {
        const x = byDb(id); if (!x) throw new TSApiError(512, 'invalid clientID');
        return { cldbid: id, cluid: x[0], name: x[1].nickname };
      });
      case 'sendtextmessage': case 'messageadd': return [];
      case 'clientgetdbidfromuid': { const x = people[p.cluid]; if (!x) throw new TSApiError(512, 'invalid clientID'); return [{ cluid: p.cluid, cldbid: x.cldbid }]; }
      case 'clientdbinfo': { const [uid, x] = byDb(p.cldbid)!; return [{ client_unique_identifier: uid, client_nickname: x.nickname, client_lastconnected: '1700000000', client_database_id: x.cldbid }]; }
      case 'clientinfo': { const [uid, x] = Object.entries(people).find(([, y]) => y.clid === String(p.clid))!; return [{ client_unique_identifier: uid, client_nickname: x.nickname, client_type: '0' }]; }
      case 'clientlist': return Object.entries(people).filter(([uid]) => !offline.includes(uid)).map(([uid, x]) => ({ clid: x.clid, cid: x.cid ?? '1', client_type: '0', client_unique_identifier: uid, client_nickname: x.nickname, client_database_id: x.cldbid, client_servergroups: x.groups.join(',') || '9' }));
      case 'servergroupsbyclientid': {
        if (add === 'silent' && byDb(p.cldbid)![1].groups.includes('8')) throw new TSApiError(-1, 'no answer', undefined, 'ECONNABORTED');
        const g = byDb(p.cldbid)![1].groups; return (g.length ? g : ['9']).map((sgid) => ({ sgid })); }
      case 'servergrouplist': return [['6', 'Admins'], ['8', 'Muted'], ['9', 'Guest']].map(([sgid, name]) => ({ sgid, name, type: '1' }));
      case 'serverinfo': return [{ virtualserver_default_server_group: '9' }];
      case 'servergroupaddclient':
        if (!add && byDb(p.cldbid)![1].groups.includes(String(p.sgid))) throw new TSApiError(2561, 'duplicate entry');
        if (add !== 'unreached') byDb(p.cldbid)![1].groups.push(String(p.sgid));
        if (add) throw new TSApiError(-1, 'no answer', undefined, add === 'unreached' ? 'ECONNREFUSED' : 'ECONNABORTED');
        return [];
      case 'servergroupdel': return [];
      case 'servergroupdelclient': { const x = byDb(p.cldbid)![1]; x.groups = x.groups.filter((g) => g !== String(p.sgid)); return []; }
      case 'banclient': return [{ banid: String(++banid) }, { banid: String(++banid) }];
      case 'banadd': return [{ banid: String(++banid) }];
      case 'banlist': return liveBans.map((id) => ({ banid: String(id) }));
      case 'channellist': return [{ cid: '1', channel_flag_default: '1' }, { cid: '7', channel_flag_default: '0' }];
      case 'clientkick': if (String(p.clid) === '404') throw new TSApiError(512, 'invalid clientID'); return [];
      case 'clientmove': if (closed[p.clid] === String(p.cid)) throw new TSApiError(781, 'invalid channel password'); return [];
      case 'whoami': return [{ client_id: '90', client_channel_id: '1' }];
      case 'channelcreate': return [{ cid: '70' }];
      case 'channeldelete': case 'bandel': case 'bandelall': return [];
    }
    throw new Error(`unexpected ${cmd}`);
  },
  executePost: (sid: number, cmd: string, p?: any): Promise<any> => ts.execute(sid, cmd, p),
  executeJsonBody: (sid: number, cmd: string, p?: any): Promise<any> => ts.execute(sid, cmd, p),
};
let connected = true;
const pool: any = {
  tryGetClient: () => (connected ? ts : null), getBotClient: () => ts,
  getClient: () => { if (!connected) throw new Error('off'); return ts; },
};

const app = createApp();
Object.assign(app.locals, { prisma, connectionPool: pool });
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/servers/1/vs/1`;
after(async () => {
  server.close();
  await prisma.$disconnect();
  fs.rmSync(dir, { recursive: true, force: true });
});

const token = (id: number, role: string) => jwt.sign({ id, username: { 1: 'testadmin', 3: 'testviewer', 4: 'testmod', 5: 'testreader', 7: 'testblind' }[id], role }, config.jwtSecret, { algorithm: 'HS256' });
const ADMIN = token(1, 'admin');
const VIEWER = token(3, 'viewer');
const MOD = token(4, 'moderator');
const READER = token(5, 'custom:1');
const BLIND = token(7, 'custom:2');
async function call(method: string, url: string, who: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(base + url, { method, headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const raw = await res.text();
  return { status: res.status, json: raw ? JSON.parse(raw) : null };
}
const fileOf = async (uid: string) => (await call('GET', `/moderation/file?uid=${encodeURIComponent(uid)}`, MOD)).json;
const newCase = async (title = 'Insults', extra: object = {}) => (await call('POST', '/moderation/cases', MOD, { uid: 'joe=', title, ...extra })).json;
const HOUR = 3_600_000;

test('reading, writing and deleting each need their own right', async () => {
  const c = await newCase();
  for (const [who, name, read, write] of [[VIEWER, 'viewer', 403, 403], [READER, 'moderation.view only', 200, 403], [BLIND, 'moderation.manage only', 403, 403], [MOD, 'moderator', 200, 201]] as const) {
    assert.equal((await call('GET', '/moderation/cases', who)).status, read, name);
    assert.equal((await call('GET', `/moderation/cases/${c.id}`, who)).status, read, name);
    assert.equal((await call('GET', '/moderation/file?uid=joe=', who)).status, read, name);
    assert.equal((await call('POST', `/moderation/cases/${c.id}/notes`, who, { text: name })).status, write, name);
    assert.equal((await call('POST', '/moderation/warnings', who, { uid: 'joe=', reason: name })).status, write, name);
  }
  assert.equal((await call('PUT', `/moderation/cases/${c.id}`, BLIND, {})).status, 403, 'writing answers with the case, so it takes the right to read');
  for (const [method, url] of [['DELETE', `/moderation/cases/${c.id}`], ['DELETE', '/moderation/file'], ['DELETE', '/moderation/notes/1'], ['DELETE', '/moderation/warnings/1'], ['GET', '/moderation/settings'], ['PUT', '/moderation/settings']]) {
    assert.equal((await call(method, url, MOD, method === 'GET' ? undefined : {})).status, 403, `${method} ${url}`);
  }
  assert.equal((await call('DELETE', `/moderation/cases/${c.id}`, ADMIN)).status, 204);
  assert.equal(await prisma.moderationNote.count(), 0, 'its notes go with it');
});

test('a case: opened, given to somebody who may take it, closed with a note, opened again', async () => {
  const c = await newCase('Insults', { note: 'Seen in the lobby', assigneeUserId: 4 });
  assert.deepEqual([c.status, c.clientNickname, c.assignee, c.createdBy, c.notes.length], ['open', 'Joe', 'testmod', 'testmod', 1]);
  assert.deepEqual((await call('GET', '/moderation/assignees', MOD)).json.map((u: any) => u.username), ['testadmin', 'testmod'], 'not the ones without the right or without access');
  for (const id of [3, 5, 6, 7, 99, '4']) assert.equal((await call('PUT', `/moderation/cases/${c.id}`, MOD, { assigneeUserId: id })).json.code, 'ASSIGNEE_NOT_ALLOWED', String(id));
  assert.equal((await call('PUT', `/moderation/cases/${c.id}`, MOD, { title: 'Renamed' })).json.assignee, 'testmod', 'only what was sent changes');

  const done = (await call('POST', `/moderation/cases/${c.id}/close`, MOD, { closingNote: 'Talked to them' })).json;
  assert.deepEqual([done.status, done.closedBy, done.closingNote], ['done', 'testmod', 'Talked to them']);
  assert.equal((await call('POST', `/moderation/cases/${c.id}/close`, MOD, {})).json.code, 'CASE_STATUS_CHANGED');
  const list = async (query: string) => (await call('GET', `/moderation/cases?${query}`, MOD)).json.items.map((i: any) => i.id);
  assert.deepEqual([await list('status=open'), await list('status=done&assignee=me'), await list('q=renam'), await list(`q=%23${c.id}`), await list('q=nothing')], [[], [c.id], [c.id], [c.id], []]);
  const again = (await call('POST', `/moderation/cases/${c.id}/reopen`, MOD)).json;
  assert.deepEqual([again.status, again.closedBy, again.closingNote], ['open', null, null]);

  assert.equal((await call('POST', '/moderation/cases', MOD, { uid: 'nobody=', title: 'x' })).json.code, 'CLIENT_NOT_FOUND');
  assert.equal((await call('POST', '/moderation/cases', MOD, { uid: 'joe=', title: ' ' })).status, 400);
  const other = await fetch(`${base.replace('/vs/1', '/vs/2')}/moderation/cases/${c.id}`, { headers: { authorization: `Bearer ${ADMIN}` } });
  assert.equal(other.status, 404, 'a case belongs to its virtual server');
  await prisma.moderationCase.deleteMany();
});

test('a warning goes into the open case, or into one of its own that is done; lifted once; protected clients only by an admin', async () => {
  const alone = (await call('POST', '/moderation/warnings', MOD, { uid: 'joe=', reason: 'Spam', durationMs: HOUR })).json;
  const own = (await call('GET', `/moderation/cases/${alone.caseId}`, MOD)).json;
  assert.deepEqual([own.status, own.title, own.warnings.length], ['done', 'Spam', 1]);
  assert.ok(Math.abs(Date.parse(alone.expiresAt) - Date.now() - HOUR) < 5000);

  const c = await newCase();
  const inCase = (await call('POST', '/moderation/warnings', MOD, { uid: 'joe=', reason: 'Again' })).json;
  assert.deepEqual([inCase.caseId, inCase.expiresAt], [c.id, null]);
  assert.equal((await call('POST', '/moderation/warnings', ADMIN, { uid: 'vip=', reason: 'x', caseId: c.id })).status, 404, 'a case of somebody else');
  for (const durationMs of [1, 'x', 1e15]) assert.equal((await call('POST', '/moderation/warnings', MOD, { uid: 'joe=', reason: 'x', durationMs })).status, 400);

  assert.equal((await call('POST', `/moderation/warnings/${inCase.id}/lift`, MOD, {})).status, 400, 'lifting needs a reason');
  const lifted = (await call('POST', `/moderation/warnings/${inCase.id}/lift`, MOD, { reason: 'Wrong person' })).json;
  assert.deepEqual([lifted.liftedBy, lifted.liftReason], ['testmod', 'Wrong person']);
  assert.equal((await call('POST', `/moderation/warnings/${inCase.id}/lift`, ADMIN, { reason: 'x' })).json.code, 'WARNING_LIFTED');

  await prisma.protectedServerGroup.create({ data: { serverConfigId: 1, sid: 1, sgid: 6 } });
  assert.equal((await call('POST', '/moderation/warnings', MOD, { uid: 'vip=', reason: 'x' })).json.code, 'PROTECTED_TARGET');
  assert.equal((await call('POST', '/moderation/notes', MOD, { uid: 'vip=', text: 'a note is fine' })).status, 201);
  assert.equal((await call('POST', '/moderation/warnings', ADMIN, { uid: 'vip=', reason: 'x' })).status, 201);
  assert.deepEqual([(await fileOf('vip=')).protected, (await fileOf('joe=')).protected], [true, false]);
  await prisma.moderationCase.deleteMany();
});

test('known clients: found by name or unique ID after they left, also with nothing but a note, newest first; moves never push a ban out of the file', async () => {
  await prisma.moderationNote.deleteMany();
  assert.equal((await call('POST', '/moderation/notes', MOD, { uid: 'vip=', text: 'only a note' })).status, 201);
  const at = (min: number) => new Date(Date.UTC(2026, 0, 1, 0, min));
  const vs = { serverConfigId: 1, sid: 1 };
  const line = (clientUid: string, clientNickname: string, kind: string, min: number, sid = 1) => ({ ...vs, sid, clientUid, clientNickname, kind, source: 'web', actor: 'testmod', createdAt: at(min) });
  await prisma.moderationAction.createMany({ data: [
    line('joe=', 'Joe', 'ban', 1), line('gone=', 'Old name', 'kick', 2), line('gone=', 'Gone', 'kick', 3), line('far=', 'Elsewhere', 'kick', 9, 2),
    ...Array.from({ length: 350 }, (_, i) => line('joe=', 'Joe', 'move', 10 + i)),
  ] });
  await prisma.moderationCase.create({ data: { ...vs, clientUid: 'case=', clientNickname: 'Özgür_C', title: 'Ärger im Channel', createdBy: 'testmod', createdAt: at(4) } });
  const names = async (q: string) => (await call('GET', `/moderation/clients?q=${encodeURIComponent(q)}`, READER)).json.map((c: any) => c.nickname);
  assert.deepEqual([await names(''), await names('go'), await names('case='), await names('Old')], [['Vip', 'Joe', 'Özgür_C', 'Gone'], ['Gone'], ['Özgür_C'], ['Old name']]);
  // SQLite's own LIKE would miss the first and take _ and % for any character.
  assert.deepEqual([await names('özGÜR'), await names('_'), await names('%')], [['Özgür_C'], ['Özgür_C'], []]);
  const found = async (q: string) => (await call('GET', `/moderation/cases?q=${encodeURIComponent(q)}`, READER)).json.total;
  assert.deepEqual([await found('ärger'), await found('ÖZGÜR'), await found('%')], [1, 1, 0]);
  assert.equal((await call('GET', '/moderation/clients', VIEWER)).status, 403);
  const file = await fileOf('joe=');
  assert.deepEqual([file.kicksAndBansTotal, file.movesTotal, file.actions.length, file.actions.at(-1).kind], [1, 350, 101, 'ban']);
  await prisma.moderationAction.deleteMany();
  await prisma.moderationCase.deleteMany();
});

test('punishment groups: only those an admin named, for a time, kept with the case', async () => {
  const c = await newCase();
  const give = (sgid: number, durationMs: unknown = HOUR) => call('POST', `/moderation/cases/${c.id}/punishments`, MOD, { sgid, durationMs });
  assert.equal((await give(8)).json.code, 'NOT_A_PUNISHMENT_GROUP');
  assert.equal((await call('PUT', '/moderation/settings', ADMIN, { punishmentGroupIds: [8, 8] })).status, 400);
  assert.equal((await call('PUT', '/moderation/settings', ADMIN, { punishmentGroupIds: [6, 8, 9, 77] })).status, 200);
  assert.deepEqual((await call('GET', '/moderation/punishment-groups', MOD)).json, [{ sgid: 8, name: 'Muted' }], 'not the protected one, the default one or one that is gone');
  const settings = async () => (await call('GET', '/moderation/settings', ADMIN)).json;
  assert.deepEqual(await settings(), {
    settings: { ...MODERATION_SETTINGS_DEFAULTS, punishmentGroupIds: [6, 8, 9, 77] },
    groups: [{ sgid: 6, name: 'Admins', blocked: 'protected' }, { sgid: 8, name: 'Muted', blocked: null }, { sgid: 9, name: 'Guest', blocked: 'default' }],
  });
  connected = false;
  assert.equal((await settings()).groups, null, 'the choice stays readable without TeamSpeak');
  connected = true;
  assert.equal((await give(6)).json.code, 'NOT_A_PUNISHMENT_GROUP', 'nobody becomes an admin through a case');
  assert.equal((await give(8, 1)).status, 400);
  assert.equal((await give(9)).json.code, 'NOT_A_PUNISHMENT_GROUP');
  assert.equal((await call('POST', '/temporary-groups', MOD, { sgid: 8, cldbid: 20, durationMs: HOUR })).status, 403, 'the page of the temporary groups stays closed');

  const given = (await give(8)).json;
  assert.deepEqual([given.sgid, given.caseId, given.grantedBy, people['joe='].groups], [8, c.id, 'testmod', ['8']]);
  assert.equal((await give(8)).json.code, 'TEMP_GROUP_EXISTS');
  assert.equal((await call('GET', `/moderation/cases/${c.id}`, MOD)).json.punishments.length, 1);
  const revoke = () => call('POST', `/moderation/cases/${c.id}/punishments/${given.id}/revoke`, MOD);
  assert.deepEqual([(await revoke()).json.state, people['joe='].groups], ['revoked', []]);
  assert.equal((await revoke()).json.code, 'TEMP_GROUP_ENDED');

  // The answer to giving the group is missing: never a membership without a deadline, never a deadline for nothing.
  const states = async () => (await call('GET', `/moderation/cases/${c.id}`, MOD)).json.punishments.map((p: any) => p.state);
  add = 'unreached';
  assert.equal((await give(8)).status, 502);
  assert.deepEqual([await states(), people['joe='].groups], [['revoked'], []]);
  add = 'lost';
  assert.equal((await give(8)).status, 201, 'TeamSpeak says the client is in it');
  await prisma.temporaryServerGroup.deleteMany({ where: { state: 'active' } });
  people['joe='].groups = [];
  add = 'silent';
  assert.equal((await give(8)).json.code, 'TEMP_GROUP_UNCONFIRMED');
  add = '';
  assert.deepEqual(await states(), ['active', 'revoked']);
  // The group is deleted: the running one can still be switched to the group a restore makes of it.
  await call('DELETE', '/server-groups/8', ADMIN, { skipBackup: true });
  assert.deepEqual(await states(), ['active', 'revoked']);
  await prisma.temporaryServerGroup.deleteMany({ where: { state: 'active' } });
  people['joe='].groups = [];

  await prisma.temporaryServerGroup.create({ data: { serverConfigId: 1, sid: 1, sgid: 8, cldbid: 20, clientUid: 'joe=', clientNickname: 'Joe', expiresAt: new Date(0), grantedBy: 'x', state: 'revoked', endedAt: new Date(0) } });
  assert.equal(await pruneTempGroups(prisma, Date.now() + 1000 * 24 * HOUR), 1, 'only the one without a case');
  await prisma.moderationCase.deleteMany();
  assert.equal((await prisma.temporaryServerGroup.findFirstOrThrow()).caseId, null, 'a deleted case lets the row go');
  await prisma.temporaryServerGroup.deleteMany();
});

test('kicks, bans and moves of every way go into the history; kicks and bans join the open case', async () => {
  await call('POST', '/clients/5/move', ADMIN, { cid: 3 });
  await call('POST', '/clients/5/kick', ADMIN, { reasonid: 4, reasonmsg: 'Out' });
  const c = await newCase();
  await call('POST', '/clients/5/ban', MOD, { time: 600, banreason: 'Spam' });
  await call('POST', '/clients/bulk/move', ADMIN, { clids: [5, 6, 99], cid: 4 });
  await call('POST', '/clients/bulk/kick', ADMIN, { clids: [5], reasonmsg: 'Bulk', dryRun: true });
  await call('POST', '/clients/bulk/kick', ADMIN, { clids: [5], reasonmsg: 'Bulk' });
  const bulkBan = (await call('POST', '/clients/bulk/ban', ADMIN, { clids: [5], time: 0 })).json;
  await call('POST', '/clients/database/ban', ADMIN, { cldbids: [20], targets: ['uid', 'name'], time: 60, reason: 'Db' });
  await call('POST', '/bans', ADMIN, { uid: 'joe=', time: 5, banreason: 'Rule' });
  await call('POST', '/bans', ADMIN, { ip: '10.0.0.1', time: 5 });
  const user = { id: 1, username: 'testadmin', role: 'admin' };
  await new TelegramActions(prisma, pool).ban(user, 1, 1, 5, 'joe=', 30);
  const raid: any = { prisma, client: ts, via: 'main', configId: 1, sid: 1, settings: { ...RAID_DEFAULTS, banIp: true }, serverName: 'S', exemptGroups: new Set(), online: [] };
  assert.equal((await carryOut(raid, { uid: 'joe=', nickname: 'Joe', cldbid: 20, ip: '10.0.0.1' } as any, 'ban')).state, 'done');

  const rows = await prisma.moderationAction.findMany({ where: { clientUid: 'joe=' }, orderBy: { id: 'asc' } });
  assert.deepEqual(rows.map((r) => [r.kind, r.source, r.actor, r.reason, r.channelId, r.durationSeconds, r.banids?.split(',').length ?? 0, r.caseId === c.id]), [
    ['move', 'web', 'testadmin', null, 3, null, 0, false],
    ['channel-kick', 'web', 'testadmin', 'Out', null, null, 0, false],
    ['ban', 'web', 'testmod', 'Spam', null, 600, 4, true],
    ['move', 'web', 'testadmin', null, 4, null, 0, false],
    ['kick', 'web', 'testadmin', 'Bulk', null, null, 0, true],
    ['ban', 'web', 'testadmin', null, null, 0, 4, true],
    ['ban', 'web', 'testadmin', 'Db', null, 60, 4, true],
    ['ban', 'web', 'testadmin', 'Rule', null, 5, 3, true],
    ['ban', 'telegram', 'testadmin', 'Banned via TS6 Orbit', null, 30, 4, true],
    ['ban', 'raid', '', RAID_DEFAULTS.banReason, null, RAID_DEFAULTS.banMinutes * 60, 4, true],
  ]);
  assert.equal(await prisma.moderationAction.count({ where: { clientUid: 'vip=' } }), 1);

  // A ban is taken back once the last of its rules is gone.
  const [a, b] = rows[2].banids!.split(',').filter(Boolean);
  await call('DELETE', `/bans/${a}`, ADMIN);
  assert.equal((await prisma.moderationAction.findUniqueOrThrow({ where: { id: rows[2].id } })).liftedAt, null);
  await call('DELETE', `/bans/${b}`, ADMIN);
  assert.equal((await fileOf('joe=')).actions.find((x: any) => x.id === rows[2].id).liftedBy, 'testadmin');
  assert.ok(bulkBan.undoId, 'the bulk ban can still be taken back');

  // Without a case it goes after the retention, with one it stays.
  await prisma.moderationAction.updateMany({ data: { createdAt: new Date(Date.now() - 400 * 24 * HOUR) } });
  assert.equal(await pruneModerationHistory(prisma), 4);
  assert.equal(await prisma.moderationAction.count({ where: { caseId: c.id } }), 7);
});

test('the file without TeamSpeak, and deleted as a whole', async () => {
  connected = false;
  const off = await fileOf('joe=');
  assert.deepEqual([off.profile, off.profileMissing, off.lastKnownNickname, off.cases.length, off.actions.length], [null, 'unreachable', 'Joe', 1, 7]);
  connected = true;
  const on = await fileOf('joe=');
  assert.deepEqual([on.profile.nickname, on.profile.cldbid, on.profile.online], ['Joe', 20, true]);
  assert.equal((await fileOf('nobody=')).profileMissing, 'unknown');
  const group = (state: string) => prisma.temporaryServerGroup.create({ data: { serverConfigId: 1, sid: 1, sgid: 8, cldbid: 20, clientUid: 'joe=', clientNickname: 'Joe', expiresAt: new Date(), grantedBy: 'x', state } });
  await group('revoked');
  const running = await group('active');
  assert.equal((await call('DELETE', '/moderation/file?uid=joe=', ADMIN)).status, 400, 'named in the body, where the change log sees it');
  assert.deepEqual((await call('DELETE', '/moderation/file', ADMIN, { uid: 'joe=' })).json, { cases: 1, warnings: 0, notes: 0, actions: 7, temporaryGroups: 1 });
  const gone = await fileOf('joe=');
  assert.deepEqual([gone.cases, gone.actions, gone.notes, gone.temporaryGroups.map((g: any) => g.id)], [[], [], [], [running.id]], 'a running membership keeps its deadline');
  const logged = async () => prisma.uiChangeLog.findFirst({ where: { method: 'DELETE', routePattern: { endsWith: '/moderation/file' }, body: { contains: 'joe=' } } });
  for (let i = 0; i < 100 && !(await logged()); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(await logged(), 'the change log names whose file it was');
  await prisma.temporaryServerGroup.deleteMany();
});

test('the history in the odd cases: what is over, what only half worked, what has no name', async () => {
  const kinds = async () => (await prisma.moderationAction.findMany({ orderBy: { id: 'asc' } })).map((r) => [r.kind, r.clientNickname, r.channelId, r.liftedBy]);
  // An absurd ban time stays readable; a ban that has run out is not "taken back" by clearing the list.
  await call('POST', '/clients/5/ban', ADMIN, { time: 1e17 });
  await call('POST', '/bans', ADMIN, { uid: 'joe=', time: 60 });
  await prisma.moderationAction.updateMany({ where: { durationSeconds: 60 }, data: { createdAt: new Date(Date.now() - HOUR) } });
  await call('POST', '/bans', ADMIN, { uid: 'joe=', time: 60 });
  await call('DELETE', '/bans', ADMIN);
  assert.deepEqual(await kinds(), [['ban', 'Joe', null, 'testadmin'], ['ban', '', null, null], ['ban', '', null, 'testadmin']]);
  connected = false;
  assert.equal((await fileOf('joe=')).lastKnownNickname, 'Joe', 'the newest record with a name');
  connected = true;
  await prisma.moderationAction.deleteMany();

  // Undoing a bulk ban of which somebody deleted one rule in TeamSpeak.
  const { undoId } = (await call('POST', '/clients/bulk/ban', ADMIN, { clids: [5], time: 0 })).json;
  liveBans = [banid];
  assert.equal((await call('POST', `/bulk-undo/${undoId}`, ADMIN, {})).status, 200);
  assert.deepEqual(await kinds(), [['ban', 'Joe', null, 'testadmin']]);
  await prisma.moderationAction.deleteMany();

  // A raid kick whose second connection had just left.
  const on = (clid: string) => ({ uid: 'joe=', clid, groups: [], cldbid: 20 });
  const raid: any = { prisma, client: ts, via: 'main', configId: 1, sid: 1, settings: RAID_DEFAULTS, serverName: 'S', exemptGroups: new Set() };
  const joe: any = { uid: 'joe=', nickname: 'Joe', cldbid: 20, ip: null };
  await carryOut({ ...raid, online: [on('5'), on('404')] }, joe, 'kick');
  await carryOut({ ...raid, online: [on('404')] }, joe, 'kick');
  assert.deepEqual(await kinds(), [['kick', 'Joe', null, null]]);
  await prisma.moderationAction.deleteMany();

  // Taken out of the support queue, and banned from the connection journal.
  const queue = await prisma.supportQueue.create({ data: { serverConfigId: 1, sid: 1, channelId: 1, settings: '{}' } });
  const waiting = () => prisma.supportCase.create({ data: { queueId: queue.id, clientUid: 'joe=', cldbid: 20, nickname: 'Joe' } });
  await call('POST', `/support-queue/cases/${(await waiting()).id}/remove`, ADMIN);
  assert.deepEqual(await kinds(), [], 'the waiting channel is the default one: nobody was moved');
  await prisma.supportQueue.update({ where: { id: queue.id }, data: { channelId: 7 } });
  people['joe='].cid = '7';
  await call('POST', `/support-queue/cases/${(await waiting()).id}/remove`, ADMIN);
  // Taken over by Vip: both go into the room; when Vip cannot, Joe is moved back (nothing to keep) or stays there (kept).
  await prisma.supportQueue.update({ where: { id: queue.id }, data: { settings: JSON.stringify({ supporterGroupIds: [6] }) } });
  const removed = await kinds();
  await prisma.moderationAction.deleteMany();
  const takes = async (id: number) => { const r = await call('POST', `/support-queue/cases/${id}/take`, ADMIN, { supporterClid: 6 }); const k = await kinds(); await prisma.moderationAction.deleteMany(); return [r.status, k]; };
  assert.deepEqual(await takes((await waiting()).id), [200, [['move', 'Joe', 70, null], ['move', 'Vip', 70, null]]]);
  closed = { 6: '70' };
  assert.deepEqual(await takes((await waiting()).id), [502, []]);
  closed = { 6: '70', 5: '7' };
  const stuck = await waiting();
  assert.deepEqual(await takes(stuck.id), [502, [['move', 'Joe', 70, null]]]);
  closed = {};
  people['joe='].cid = '70';
  assert.equal((await call('POST', `/support-queue/cases/${stuck.id}/bring-back`, ADMIN)).status, 200);
  assert.deepEqual([removed, await kinds()], [[['move', 'Joe', 1, null]], [['move', 'Joe', 7, null]]]);
  await prisma.moderationAction.deleteMany();
  app.locals.ipBans = { isBlocked: () => false, assertBannable: async (ip: string) => ({ ip }) };
  const journal = (body: object) => fetch(`${base.split('/servers')[0]}/connection-journal/bans/ts`, {
    method: 'POST', headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }, body: JSON.stringify({ ip: '10.0.0.1', configId: 1, virtualServerId: 1, duration: 60, nickname: 'Joe', ...body }),
  });
  assert.equal((await journal({ uid: 'joe=' })).status, 201);
  assert.equal((await journal({})).status, 201);
  assert.deepEqual(await kinds(), [['ban', 'Joe', null, null]]);
  delete app.locals.ipBans;
  await prisma.moderationAction.deleteMany();
});

test('reports: one open case per client, each report taken in once', async () => {
  const report = (over: object = {}) => createReportCase(prisma, {
    serverConfigId: 1, sid: 1, source: 'portal', target: { uid: 'joe=', nickname: 'Joe' }, reporter: { uid: 'vip=', name: 'Vip' }, text: 'Insulted\nme', ...over,
  });
  const first = await report();
  assert.equal(first.created, true);
  assert.deepEqual(await report(), { caseId: first.caseId, created: false }, 'the same person again');
  assert.deepEqual(await report({ reporter: { uid: 'third=', name: 'Third' } }), { caseId: first.caseId, created: true });
  const complaint = { source: 'complaint', externalKey: '1:1:20:21:1700000000' };
  assert.equal((await report(complaint)).created, true);
  assert.equal((await report(complaint)).created, false);
  await assert.rejects(report({ reporter: { uid: 'joe=', name: 'Joe' } }), /themselves/);
  const c = (await call('GET', `/moderation/cases/${first.caseId}`, MOD)).json;
  assert.deepEqual([c.title, c.source, c.reports.length], ['Insulted me', 'portal', 3]);
  await call('POST', `/moderation/cases/${c.id}/close`, MOD);
  assert.equal((await report(complaint)).created, false, 'a complaint that is known does not come back after the case is done');
  assert.notEqual((await report()).caseId, first.caseId, 'a new report after that opens a new case');
});

const rule = (over: Partial<ModerationRule>): ModerationRule => ({ warnings: 3, days: 30, action: 'ban', durationMs: 86_400_000, sgid: null, ...over });
const wipe = async () => {
  await prisma.moderationCase.deleteMany();
  await prisma.moderationAction.deleteMany();
  await prisma.moderationSuggestion.deleteMany();
  await prisma.moderationDroppedComplaint.deleteMany();
  await prisma.temporaryServerGroup.deleteMany();
  for (const p of Object.values(people)) p.groups = p.groups.filter((g) => g === '6');
  sent = [];
};

test('which rule fits: only active warnings inside the days, the strictest first, back only after a new one', () => {
  const now = Date.now();
  const w = (id: number, days: number, over: object = {}) => ({ id, createdAt: new Date(now - days * 86_400_000), expiresAt: null, liftedAt: null, ...over });
  const three = [w(1, 20), w(2, 10), w(3, 1)];
  const fit = (rules: ModerationRule[], ws: any[], handled = 0) => moderationSuggestion(rules, ws, handled, now);
  assert.deepEqual(fit([rule({})], three)!.warningIds, [3, 2, 1]);
  assert.equal(fit([rule({})], three.slice(1)), null, 'two are not enough');
  assert.equal(fit([rule({})], [w(1, 20, { expiresAt: new Date(now - 1) }), ...three.slice(1)]), null, 'an expired one does not count');
  assert.equal(fit([rule({})], [w(1, 20, { liftedAt: new Date(now) }), ...three.slice(1)]), null, 'nor a lifted one');
  assert.equal(fit([rule({})], [w(1, 31), ...three.slice(1)]), null, 'nor one from before');
  const rules = [rule({ action: 'kick', durationMs: 0, warnings: 1 }), rule({ action: 'group', sgid: 8, warnings: 2 }), rule({}), rule({ durationMs: 0, warnings: 4 }), rule({ durationMs: 3_600_000, warnings: 2 })];
  assert.equal(fit(rules, three)!.rule, rules[2], 'the longer ban');
  assert.equal(fit(rules, [...three, w(4, 0)])!.rule, rules[3], 'a permanent ban is the longest');
  assert.equal(fit(rules, three.slice(2))!.rule, rules[0]);
  assert.equal(fit([rule({})], three, 3), null, 'handled');
  assert.deepEqual(fit([rule({})], [...three, w(4, 0)], 3)!.warningIds, [4, 3, 2, 1], 'back with a new warning');
});

test('settings: each part on its own, and only what makes sense', async () => {
  const put = async (body: object) => { const r = await call('PUT', '/moderation/settings', ADMIN, body); return r.status === 200 ? r.json.settings : r.json.code ?? r.status; };
  assert.deepEqual((await put({ punishmentGroupIds: [8] })).rules, []);
  const rules = [rule({}), rule({ action: 'group', sgid: 8, durationMs: HOUR, warnings: 2 }), rule({ action: 'kick', durationMs: 0, warnings: 1 })];
  assert.deepEqual((await put({ rules })).punishmentGroupIds, [8], 'the rest stays');
  assert.deepEqual((await put({ complaints: false })).rules, rules);
  assert.equal(await put({ punishmentGroupIds: [] }), 'RULE_GROUP_NOT_ALLOWED');
  for (const bad of [{}, { complaints: 1 }, { rules: 'x' }, { rules: [null] }, { rules: [rule({ warnings: 0 })] }, { rules: [rule({ days: 1.5 })] }, { rules: [rule({ durationMs: 1500 })] }, { rules: [rule({ action: 'kick' })] },
    { rules: [rule({ action: 'group', sgid: 8, durationMs: 0 })] }, { rules: [rule({ sgid: 8 })] }, { rules: [rule({ action: 'move' as any })] }, { rules: Array(11).fill(rule({})) },
    { notice: null }, { notice: { texts: null, timeZone: 'Moon' } }, { notice: { texts: { expiring: 'x' }, timeZone: 'UTC' } }, { notice: { texts: { expiring: 'x', permanent: ' ' }, timeZone: 'UTC' } }]) {
    assert.equal(await put(bad), 400, JSON.stringify(bad));
  }
  assert.equal(await put({ rules: [rule({ action: 'group', sgid: 9 })] }), 'RULE_GROUP_NOT_ALLOWED');
  await put({ complaints: true, rules: [] });
});

test('a warned client is told: at once, offline by both ways, and never too late', async () => {
  await wipe();
  const warn = async (body: object = {}) => (await call('POST', '/moderation/warnings', MOD, { uid: 'joe=', reason: 'Ad "x" $&', notify: true, language: 'de', ...body })).json;
  await call('PUT', '/moderation/settings', ADMIN, { notice: { texts: null, timeZone: 'Europe/Berlin' } });
  assert.equal((await warn({ notify: undefined })).notice, null, 'only when asked for');
  assert.equal(sent.length, 0);
  const online = await warn({ durationMs: HOUR });
  assert.deepEqual(online.notice.sent, ['message']);
  assert.deepEqual([sent[0][0], sent[0][1].target], ['sendtextmessage', 5]);
  assert.equal(sent[0][1].msg, `Hallo Joe, du wurdest verwarnt: "Ad "x" $&". Die Verwarnung gilt bis ${formatNoticeDate(Date.parse(online.expiresAt), 'Europe/Berlin')}.`);

  sent = []; offline = ['joe='];
  await call('PUT', '/moderation/settings', ADMIN, { notice: { texts: { expiring: 'E {reason}', permanent: 'P {reason} {expires}|{nope}' }, timeZone: 'UTC' } });
  assert.deepEqual((await call('GET', '/moderation/notice', MOD)).json.texts.expiring, 'E {reason}');
  const off = await warn({ reason: 'one' });
  assert.deepEqual([off.notice.sent, off.notice.waiting, sent.map(([c]) => c), sent[0][1].message], [['offline'], true, ['messageadd'], 'P one |{nope}']);
  const lifted = await warn({ reason: 'two' });
  await call('POST', `/moderation/warnings/${lifted.id}/lift`, MOD, { reason: 'mistake' });
  sent = [];
  await moderationPass(prisma, pool);
  assert.equal(sent.length, 0, 'still offline');
  offline = [];
  await moderationPass(prisma, pool);
  await moderationPass(prisma, pool);
  assert.deepEqual(sent.map(([c, p]) => [c, p.msg]), [['sendtextmessage', 'P one |{nope}']], 'once, and not about the lifted one');
  const notices = new Map((await fileOf('joe=')).warnings.map((w: any) => [w.id, w.notice]));
  const arrived = notices.get(off.id) as any;
  assert.ok(arrived.messageAt > arrived.at, 'the private message has a time of its own');
  assert.deepEqual([(notices.get(off.id) as any).sent, (notices.get(off.id) as any).waiting, (notices.get(lifted.id) as any).waiting], [['offline', 'message'], undefined, undefined]);

  refuse = { sendtextmessage: 2568, messageadd: 2568 };
  const refused = await warn();
  assert.deepEqual([refused.notice.sent, refused.notice.waiting], [[], undefined]);
  assert.match(refused.notice.error, /i_needed_power/);

  // Gone between the list and the message, or the flood protection: the private message waits, and only while the server runs.
  for (const code of [1540, 524]) {
    refuse = { sendtextmessage: code };
    const w = await warn({ reason: `late ${code}` });
    assert.deepEqual([w.notice.sent, w.notice.waiting], [['offline'], true], String(code));
    await moderationPass(prisma, pool);
    refuse = {}; serverStatus = 'virtual online'; asked = []; sent = [];
    await moderationPass(prisma, pool);
    assert.deepEqual(asked, [0], 'a stopped server is asked nothing');
    serverStatus = 'online';
    await moderationPass(prisma, pool);
    assert.deepEqual(sent.map(([, p]) => p.msg), [`P late ${code} |{nope}`]);
  }
  refuse = { clientlist: 2568 };
  assert.deepEqual((await warn()).notice.sent, ['offline'], 'nobody knows whether they are online');
  refuse = {};
  await call('PUT', '/moderation/settings', ADMIN, { notice: MODERATION_SETTINGS_DEFAULTS.notice });
  assert.match(renderWarningNotice(MODERATION_SETTINGS_DEFAULTS.notice, 'en', { client: '{reason}', reason: 'r', expiresAt: null }), /^Hello \{reason\}, .*"r".*does not expire/, 'a name is no placeholder');
});

test('a suggestion: carried out with the right for it, dismissed with a reason, never twice', async () => {
  await wipe();
  await call('PUT', '/moderation/settings', ADMIN, { punishmentGroupIds: [8], rules: [rule({})] });
  await prisma.customRole.update({ where: { id: 1 }, data: { permissions: JSON.stringify(['moderation.view', 'moderation.manage']) } });
  await loadRoleTable(prisma);
  const warn = async (body: object = {}) => (await call('POST', '/moderation/warnings', MOD, { uid: 'joe=', reason: 'w', ...body })).json;
  const suggestion = async () => (await fileOf('joe=')).suggestion;
  const send = async (what: string, who: string, body: object) => { const r = await call('POST', `/moderation/suggestion/${what}`, who, { uid: 'joe=', reason: 'Three warnings', ...body }); return r.json?.code ?? r.status; };
  await warn(); const second = await warn();
  assert.equal(await suggestion(), null);
  const last = await warn();
  const s = await suggestion();
  assert.equal(s.warningIds.length, 3);
  assert.equal(await send('apply', VIEWER, { key: s.key }), 'ROLE_FORBIDDEN');
  assert.equal(await send('apply', READER, { key: s.key }), 'ROLE_FORBIDDEN', 'a ban takes the right to ban');
  assert.equal(await send('apply', MOD, { key: 'old' }), 'SUGGESTION_CHANGED');
  assert.equal(await send('apply', MOD, { key: s.key, reason: '' }), 400);
  refuse = { banclient: 2568 };
  assert.equal(await send('apply', MOD, { key: s.key }), 2568);
  refuse = {};
  assert.equal((await suggestion()).key, s.key, 'nothing was done, so it stands');
  sent = [];
  assert.deepEqual((await Promise.all([1, 2].map(() => send('apply', MOD, { key: s.key })))).sort(), [204, 'SUGGESTION_CHANGED'], 'two at once: one ban');
  assert.deepEqual(sent.map(([c, p]) => [c, p.clid, p.time, p.banreason]), [['banclient', 5, 86400, 'Three warnings']]);
  let file = await fileOf('joe=');
  assert.deepEqual([file.suggestion, file.decisions, file.actions.map((a: any) => [a.kind, a.durationSeconds, a.caseId])], [null, [], [['ban', 86400, last.caseId]]]);

  await call('POST', `/moderation/warnings/${second.id}/lift`, MOD, { reason: 'mistake' });
  assert.equal(await suggestion(), null);
  await warn();
  offline = ['joe=']; sent = [];
  assert.equal(await send('apply', MOD, { key: (await suggestion()).key }), 204);
  assert.deepEqual([sent[0][0], sent[0][1].uid], ['banadd', 'joe='], 'offline');

  await call('PUT', '/moderation/settings', ADMIN, { rules: [rule({ action: 'kick', durationMs: 0 })] });
  await warn();
  const kick = (await suggestion()).key;
  assert.equal(await send('apply', MOD, { key: kick }), 'CLIENT_OFFLINE');
  offline = [];
  assert.equal(await send('apply', MOD, { key: kick, reason: 'x'.repeat(81) }), 400, 'the client would not see all of it');
  assert.equal(await send('dismiss', READER, { key: kick, reason: 'They said sorry' }), 204);
  file = await fileOf('joe=');
  assert.deepEqual([file.suggestion, file.decisions.map((d: any) => [d.reason, d.createdBy, d.rule.action])], [null, [['They said sorry', 'testreader', 'kick']]]);

  await call('PUT', '/moderation/settings', ADMIN, { rules: [rule({ action: 'group', sgid: 8, durationMs: HOUR })] });
  const newest = await warn();
  assert.equal(await send('apply', READER, { key: (await suggestion()).key }), 204, 'a punishment group takes no more than writing');
  file = await fileOf('joe=');
  assert.deepEqual(file.temporaryGroups.map((g: any) => [g.sgid, g.state]), [[8, 'active']]);
  assert.equal((await prisma.temporaryServerGroup.findFirst())!.caseId, newest.caseId);
  assert.deepEqual(file.decisions.map((d: any) => [d.outcome, d.rule.action]), [['applied', 'group'], ['dismissed', 'kick']], 'the reason for a group stands nowhere else');

  // Another warning while the group still runs: it runs on instead of being refused.
  const before = (await prisma.temporaryServerGroup.findFirst())!;
  await call('PUT', '/moderation/settings', ADMIN, { rules: [rule({ action: 'group', sgid: 8, durationMs: 2 * HOUR })] });
  await warn();
  people['joe='].groups = [];
  assert.equal(await send('apply', READER, { key: (await suggestion()).key }), 204);
  const longer = await prisma.temporaryServerGroup.findMany();
  assert.deepEqual([longer.length, longer[0].id, longer[0].expiresAt > before.expiresAt, people['joe='].groups], [1, before.id, true, ['8']], 'and is given again when somebody took it away');
  await call('PUT', '/moderation/settings', ADMIN, { rules: [rule({ action: 'group', sgid: 8, durationMs: HOUR })] });
  await warn();
  assert.equal(await send('apply', READER, { key: (await suggestion()).key }), 204);
  assert.deepEqual((await prisma.temporaryServerGroup.findFirst())!.expiresAt, longer[0].expiresAt, 'never shorter');
  // Taken away again, and this time TeamSpeak's answer gets lost: the deadline is the new one all the same.
  await call('PUT', '/moderation/settings', ADMIN, { rules: [rule({ action: 'group', sgid: 8, durationMs: 5 * HOUR })] });
  await warn();
  people['joe='].groups = []; lost = ['servergroupaddclient'];
  assert.equal(await send('apply', READER, { key: (await suggestion()).key }), 'SUGGESTION_UNCONFIRMED');
  lost = [];
  assert.ok((await prisma.temporaryServerGroup.findFirst())!.expiresAt > longer[0].expiresAt);

  // The answer to the ban gets lost: it may have been carried out, so it is not offered again, and the file says so.
  await call('PUT', '/moderation/settings', ADMIN, { rules: [rule({})] });
  await warn();
  lost = ['banclient'];
  assert.equal(await send('apply', MOD, { key: (await suggestion()).key }), 'SUGGESTION_UNCONFIRMED');
  lost = [];
  file = await fileOf('joe=');
  assert.deepEqual([file.suggestion, file.decisions[0].outcome, file.decisions[0].rule.action], [null, 'unconfirmed', 'ban']);
  // The case is deleted while TeamSpeak is busy: the ban was carried out all the same, and the history has it.
  const doomed = await warn();
  const key = (await suggestion()).key;
  const execute = ts.execute;
  ts.execute = async (sid, cmd, p) => { if (cmd === 'banclient') await prisma.moderationCase.delete({ where: { id: doomed.caseId } }); return execute(sid, cmd, p); };
  assert.equal(await send('apply', MOD, { key }), 204);
  ts.execute = execute;
  file = await fileOf('joe=');
  assert.deepEqual([file.actions[0].kind, file.actions[0].caseId, file.decisions[0].outcome], ['ban', null, 'unconfirmed'], 'the decision before it is the last one shown');

  await call('DELETE', '/moderation/file', ADMIN, { uid: 'joe=' });
  assert.equal(await prisma.moderationSuggestion.count(), 0);
  people['joe='].groups = [];
  for (let i = 0; i < 3; i++) await call('POST', '/moderation/warnings', ADMIN, { uid: 'vip=', reason: 'w' });
  const vip = (await fileOf('vip=')).suggestion.key;
  assert.equal((await call('POST', '/moderation/suggestion/apply', MOD, { uid: 'vip=', key: vip, reason: 'x' })).status, 403, 'protected');
  await call('PUT', '/moderation/settings', ADMIN, { rules: [] });
});

test('complaints become cases, and leave TeamSpeak when the case is done or deleted', async () => {
  await wipe();
  const vs = { serverConfigId: 1, sid: 1 };
  const sync = () => syncComplaints(prisma, ts as any, vs);
  const about = (tcldbid: string, fcldbid: string, message = 'Spam', timestamp = '1700000000') => ({ tcldbid, fcldbid, message, timestamp, tname: byDb(tcldbid)?.[1].nickname ?? 'Gone', fname: 'F' + fcldbid });
  await call('PUT', '/moderation/settings', ADMIN, { complaints: false });
  complaints = [about('20', '21')];
  await sync();
  assert.equal(await prisma.moderationCase.count(), 0, 'switched off');
  await call('PUT', '/moderation/settings', ADMIN, { complaints: true });
  // A second one about Joe from a deleted profile, one without a text, one about a deleted profile, one about oneself.
  complaints = [about('20', '21'), about('20', '55', ''), about('55', '20'), about('21', '21')];
  await sync();
  await sync();
  const list = (await call('GET', '/moderation/cases', MOD)).json;
  assert.deepEqual(list.items.map((c: any) => [c.clientUid, c.source, c.status, c.title]), [['joe=', 'complaint', 'open', 'Spam']]);
  assert.equal(list.complaintsError, undefined);
  const c = (await call('GET', `/moderation/cases/${list.items[0].id}`, MOD)).json;
  assert.deepEqual(c.reports.map((r: any) => [r.reporterName, r.text, r.reportedAt]).sort(), [['F21', 'Spam', '2023-11-14T22:13:20.000Z'], ['F55', '–', '2023-11-14T22:13:20.000Z']]);
  assert.equal((await fileOf('joe=')).cases.length, 1);
  assert.equal(complaints.length, 4, 'an open case leaves them in TeamSpeak');

  refuse = { complaindel: 2568 };
  await call('POST', `/moderation/cases/${c.id}/close`, MOD, {});
  await sync();
  assert.match((await call('GET', '/moderation/cases', MOD)).json.complaintsError, /i_needed_power/);
  refuse = {};
  await sync();
  assert.equal(complaintsProblem(vs), undefined);
  assert.deepEqual(complaints.map((x) => x.tcldbid), ['55', '21'], 'both of the done case are gone');

  // The same two again later: a new case, which an admin deletes while TeamSpeak cannot be reached.
  complaints = [about('20', '21', 'Again', '1700009999')];
  await sync();
  const again = (await call('GET', '/moderation/cases?status=open', MOD)).json.items[0];
  assert.notEqual(again.id, c.id);
  connected = false;
  assert.equal((await call('DELETE', `/moderation/cases/${again.id}`, ADMIN)).status, 204);
  connected = true;
  assert.equal(complaints.length, 1);
  await sync();
  assert.deepEqual([complaints.length, await prisma.moderationCase.count()], [0, 1], 'taken off TeamSpeak, and no new case');
  await sync();
  assert.equal(await prisma.moderationDroppedComplaint.count(), 0, 'nothing left to remember');
  // Deleted while they are not taken in: it does not come back once they are again, and is forgotten with TeamSpeak.
  complaints = [about('20', '21', 'Off', '1700009998')];
  await sync();
  const off = (await call('GET', '/moderation/cases?status=open', MOD)).json.items[0];
  await call('PUT', '/moderation/settings', ADMIN, { complaints: false });
  await call('DELETE', `/moderation/cases/${off.id}`, ADMIN);
  await sync();
  assert.deepEqual([complaints.length, await prisma.moderationDroppedComplaint.count()], [1, 1], 'switched off, TeamSpeak is left alone');
  await call('PUT', '/moderation/settings', ADMIN, { complaints: true });
  await sync();
  assert.deepEqual([complaints.length, await prisma.moderationCase.count()], [0, 1]);
  await prisma.moderationDroppedComplaint.create({ data: { ...vs, externalKey: 'x' } });
  await call('PUT', '/moderation/settings', ADMIN, { complaints: false });
  await sync();
  assert.equal(await prisma.moderationDroppedComplaint.count(), 0);
  await call('PUT', '/moderation/settings', ADMIN, { complaints: true });

  // The job does the same for the running virtual servers.
  complaints = [about('20', '21', 'Job', '1700010000')];
  await moderationPass(prisma, pool);
  assert.equal((await call('GET', '/moderation/cases?status=open', MOD)).json.items[0].title, 'Job');
  complaints = [];
});
