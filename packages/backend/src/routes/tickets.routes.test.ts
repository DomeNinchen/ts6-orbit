// Support tickets (#706) through the real app, from both sides: the portal's sign-in and the web user's rights,
// the change log, a real SQLite database and a stand-in for TeamSpeak.
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { normalizePortalSettings, portalDefaults, portalSettingsProblem, TICKET_LIMITS, type PortalSettings } from '@ts6/common';
import { PrismaClient } from '../generated/prisma/client.js';
import { config } from '../config.js';
import { TSApiError } from '../middleware/error-handler.js';
import { flushChangeLog } from '../utils/change-log.js';
import { moderationPass } from '../utils/moderation-job.js';
import { signPortalAccess } from '../utils/portal-auth.js';
import { loadRoleTable } from '../utils/role-table.js';
import { pruneTickets } from '../utils/tickets.js';
import { freshDatabase } from './bot-routes.test-helpers.js';
import { portalTicketLimiter } from './portal-tickets.routes.js';

const DAY = 86_400_000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-tickets-'));
process.env.MUSIC_DIR ??= dir;
const { createApp } = await import('../app.js');
const dbFile = path.join(dir, 'ts6webui.db');
freshDatabase(dbFile).close();
const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbFile}` }) });
await prisma.customRole.create({ data: { id: 1, name: 'No tickets', permissions: JSON.stringify(['moderation.view']) } as any });
await prisma.user.createMany({
  data: ([[1, 'testadmin', 'admin'], [4, 'testmod', 'moderator'], [5, 'testreader', 'custom:1']] as const).map(([id, username, role]) => ({ id, username, displayName: username, role, passwordHash: 'x' })),
});
await prisma.userServerAccess.createMany({ data: [4, 5].map((userId) => ({ userId, serverConfigId: 1, allVirtualServers: true })) });
await loadRoleTable(prisma);
for (const [id, uid, sid] of [[1, 'U=', 1], [2, 'V=', 1], [3, 'U=', 2]] as const) await prisma.portalUser.create({ data: { id, serverConfigId: 1, sid, uid, cldbid: 4 + id, nickname: `N${id}` } });

let online: string[];
let sent: Array<[number, string, any]>;
let asked: number[];
let refuse: Record<string, number>;
let status: string;
let connected: boolean;
const ts = {
  async execute(sid: number, cmd: string): Promise<any> {
    if (cmd === 'serverlist') return [{ virtualserver_id: '1', virtualserver_status: status }];
    if (cmd === 'servergroupsbyclientid') return [{ sgid: '6', name: 'Guest' }];
    if (cmd === 'clientdbinfo') return [{ client_unique_identifier: 'U=' }];
    asked.push(sid);
    if (cmd === 'clientlist') return online.map((uid, i) => ({ clid: String(10 + i), client_type: '0', client_unique_identifier: uid }));
    return [];
  },
  async executePost(): Promise<any> { return []; },
  async executeJsonBody(sid: number, cmd: string, p: any): Promise<any> {
    asked.push(sid);
    if (refuse[cmd]) throw new TSApiError(refuse[cmd], 'refused');
    sent.push([sid, cmd, p]);
    return [];
  },
};
const pool: any = { tryGetClient: () => (connected ? ts : null), getClient: () => ts, getBotClient: () => ts };
const app = createApp();
Object.assign(app.locals, { prisma, connectionPool: pool });
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
after(async () => { server.close(); await prisma.$disconnect(); fs.rmSync(dir, { recursive: true, force: true }); });

async function settings(tickets: Record<string, unknown> = {}, sid = 1) {
  const value = JSON.stringify({ ...portalDefaults(), enabled: true, features: { tickets: { enabled: true, groups: [], ...tickets } } });
  await prisma.portalSettings.upsert({ where: { serverConfigId_sid: { serverConfigId: 1, sid } }, create: { serverConfigId: 1, sid, settings: value }, update: { settings: value } });
}
beforeEach(async () => {
  online = []; sent = []; asked = []; refuse = {}; status = 'online'; connected = true;
  (portalTicketLimiter as any).hits.clear();
  await prisma.portalTicket.deleteMany();
  await settings(); await settings({}, 2);
});

async function request(url: string, method: string, token: string, body?: unknown) {
  const res = await fetch(api + url, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, text };
}
/** Portal user 1 (U=) and 2 (V=) on virtual server 1, 3 (U=) on virtual server 2. */
const portal = (method: string, url = '', body?: unknown, user = 1) => request(`/portal/tickets${url}`, method, signPortalAccess({ id: user, serverConfigId: 1, sid: user === 3 ? 2 : 1 }), body);
const web = (id: number, username: string, role: string) => jwt.sign({ id, username, role }, config.jwtSecret, { algorithm: 'HS256' });
const ADMIN = web(1, 'testadmin', 'admin'), MOD = web(4, 'testmod', 'moderator'), READER = web(5, 'testreader', 'custom:1');
const team = (method: string, url = '', body?: unknown, who = MOD, sid = 1) => request(`/servers/1/vs/${sid}/tickets${url}`, method, who, body);
const open = async (subject = 'Help', user = 1) => (await portal('POST', '', { subject, text: 'Please' }, user)).json.id as number;
const statusOf = async (id: number) => (await prisma.portalTicket.findUnique({ where: { id } }))!.status;

test('from the question to the answer and back: each side sees what it may', async () => {
  const id = await open('Room for our clan');
  assert.deepEqual((await team('GET', '/count')).json, { open: 1 });
  online = ['U='];
  const answered = await team('POST', `/${id}/messages`, { ticketText: 'Which size?' });
  assert.equal(answered.status, 201, answered.text);
  assert.deepEqual([answered.json.status, answered.json.nickname, answered.json.messages.map((m: any) => [m.author, m.text])], ['answered', 'N1', [[null, 'Please'], ['testmod', 'Which size?']]]);
  assert.deepEqual(answered.json.messages[1].notice.sent, ['message']);
  assert.deepEqual(sent, [[1, 'sendtextmessage', { targetmode: 1, target: 10, msg: `Ticket #${id}: Room for our clan\n\nWhich size?` }]]);
  assert.deepEqual((await team('GET', '/count')).json, { open: 0 });

  const seen = await portal('GET', `/${id}`);
  assert.deepEqual(seen.json.messages.map((m: any) => [m.fromTeam, m.text]), [[false, 'Please'], [true, 'Which size?']]);
  assert.equal((await team('POST', `/${id}/close`)).json.closedBy, 'testmod');
  for (const r of [seen, await portal('GET', `/${id}`), await portal('GET')]) assert.ok(!/testmod|notice|closedBy|"uid"/.test(r.text), r.text);

  assert.equal((await portal('POST', `/${id}/messages`, { text: 'Twenty people' })).status, 204);
  const again = (await team('GET', `/${id}`)).json;
  assert.deepEqual([again.status, again.closedAt, again.closedBy, again.messages.length], ['open', null, null, 3], 'a new message opens it again');
  assert.equal((await portal('POST', `/${id}/close`)).status, 204);
  assert.deepEqual([(await team('GET', `/${id}`)).json.closedBy, await statusOf(id)], [null, 'closed']);
  assert.equal((await team('POST', `/${id}/messages`, { ticketText: 'One more thing' })).json.status, 'answered', 'the team opens it again as well');
});

test('somebody else\'s ticket does not exist, neither for another identity nor on another virtual server', async () => {
  const id = await open();
  for (const user of [2, 3]) {
    assert.deepEqual((await portal('GET', '', undefined, user)).json, []);
    for (const [m, url, body] of [['GET', `/${id}`], ['POST', `/${id}/messages`, { text: 'x' }], ['POST', `/${id}/close`]] as const) {
      const r = await portal(m, url, body, user);
      assert.deepEqual([r.status, r.json.code], [404, 'TICKET_GONE'], `${user} ${m} ${url}`);
    }
  }
  for (const [m, url, body] of [['GET', `/${id}`], ['POST', `/${id}/messages`, { ticketText: 'x' }], ['POST', `/${id}/close`], ['DELETE', `/${id}`]] as const) assert.equal((await team(m, url, body, ADMIN, 2)).status, 404, `${m} ${url}`);
  assert.deepEqual([await statusOf(id), await prisma.portalTicketMessage.count(), sent.length], ['open', 1, 0]);
  assert.equal((await portal('GET', `/${id}`)).status, 200, 'positive control');
});

test('who may: the function in the portal, the right of the web user, deleting for admins', async () => {
  const id = await open();
  for (const [m, url] of [['GET', ''], ['GET', '/count'], ['GET', `/${id}`], ['POST', `/${id}/messages`], ['POST', `/${id}/close`], ['DELETE', `/${id}`]] as const) assert.equal((await team(m, url, m === 'POST' ? {} : undefined, READER)).status, 403, `${m} ${url}`);
  assert.equal((await team('DELETE', `/${id}`)).status, 403, 'a moderator does not delete');
  assert.equal((await team('DELETE', `/${id}`, undefined, ADMIN)).status, 204);
  assert.equal(await prisma.portalTicketMessage.count(), 0, 'its messages go with it');
  assert.equal((await team('POST', `/${id}/messages`, { ticketText: 'x' })).json.code, 'TICKET_GONE');
  await settings({ groups: [77] });
  assert.equal((await portal('GET')).status, 403);
  await settings({ enabled: false });
  assert.equal((await portal('POST', '', { subject: 'a', text: 'b' })).status, 404);
});

test('at most three that are not closed, also at once and when one is opened again; messages per hour are limited', async () => {
  const first = await open('1');
  await portal('POST', `/${first}/close`);
  const all = await Promise.all(['2', '3', '4', '5'].map((subject) => portal('POST', '', { subject, text: 'x' })));
  assert.deepEqual(all.map((r) => r.status).sort(), [201, 201, 201, 409]);
  assert.equal(all.find((r) => r.status === 409)!.json.code, 'TICKET_LIMIT');
  assert.equal((await portal('POST', `/${first}/messages`, { text: 'again' })).json.code, 'TICKET_LIMIT');
  assert.equal(await statusOf(first), 'closed');
  const id = all.find((r) => r.status === 201)!.json.id;
  assert.equal((await portal('POST', `/${id}/messages`, { text: 'more' })).status, 204, 'one that is open anyway');
  assert.equal((await portal('POST', '', { subject: 'a', text: 'b' }, 2)).status, 201, 'another identity');
  for (let i = 5; i < TICKET_LIMITS.messagesPerHour; i++) assert.equal((await portal('POST', `/${id}/messages`, { text: 'more' })).status, 204);
  const last = await portal('POST', `/${id}/messages`, { text: 'more' });
  assert.deepEqual([last.status, last.json.code], [429, 'TICKET_TOO_FAST']);
});

test('text and subject are checked, at the limits they are taken', async () => {
  for (const body of [{}, { subject: 'a' }, { text: 'b' }, { subject: ' ', text: 'b' }, { subject: 'a\nb', text: 'b' }, { subject: 'a'.repeat(101), text: 'b' }, { subject: 'a', text: 'b'.repeat(2001) }, { subject: ['a'], text: 'b' }]) {
    const r = await portal('POST', '', body);
    assert.deepEqual([r.status, r.json.code], [400, 'TICKET_INVALID'], JSON.stringify(body).slice(0, 40));
  }
  assert.equal(await prisma.portalTicket.count(), 0);
  const id = (await portal('POST', '', { subject: 'ä'.repeat(100), text: 'ä'.repeat(2000) })).json.id;
  assert.equal((await team('POST', `/${id}/messages`, { ticketText: ' ' })).status, 400);
  assert.equal((await team('POST', `/${id}/messages`, { text: 'under the old name' })).status, 400);
});

test('an answer to somebody offline: an offline message at once, a private one when they are back', async () => {
  const id = await open('Hello');
  const r = await team('POST', `/${id}/messages`, { ticketText: 'Here' });
  const message = `Ticket #${id}: Hello\n\nHere`;
  assert.deepEqual([r.json.messages[1].notice.sent, r.json.messages[1].notice.waiting], [['offline'], true]);
  assert.deepEqual(sent, [[1, 'messageadd', { cluid: 'U=', subject: `Ticket #${id}: Hello`, message }]]);
  sent = [];
  await moderationPass(prisma, pool);
  assert.equal(sent.length, 0);
  online = ['V=', 'U='];
  await moderationPass(prisma, pool);
  await moderationPass(prisma, pool);
  assert.deepEqual(sent, [[1, 'sendtextmessage', { targetmode: 1, target: 11, msg: message }]], 'once');
  const { notice } = (await team('GET', `/${id}`)).json.messages[1];
  assert.deepEqual([notice.sent, notice.waiting, typeof notice.messageAt], [['offline', 'message'], undefined, 'string']);
});

test('no connection or a stopped virtual server: the answer is stored and waits, the server is not asked', async () => {
  const id = await open();
  for (const off of [() => { connected = false; }, () => { connected = true; status = 'offline'; }]) {
    off(); asked = [];
    const r = await team('POST', `/${id}/messages`, { ticketText: 'Later' });
    assert.equal(r.status, 201);
    assert.deepEqual([r.json.messages.at(-1).notice.sent, r.json.messages.at(-1).notice.waiting], [[], true]);
    await moderationPass(prisma, pool);
    assert.deepEqual(asked, []);
  }
  status = 'online'; online = ['U='];
  await moderationPass(prisma, pool);
  assert.equal(sent.length, 2);
});

test('TeamSpeak refuses for flooding: the next message waits too instead of making it worse', async () => {
  const id = await open();
  for (const t of ['1', '2']) await team('POST', `/${id}/messages`, { ticketText: t });
  online = ['U=']; sent = []; asked = []; refuse = { sendtextmessage: 524 };
  await moderationPass(prisma, pool);
  assert.equal(asked.filter((s) => s === 1).length, 3, 'client list, one message, the complaints');
  assert.equal(await prisma.portalTicketMessage.count({ where: { pendingNotice: { not: null } } }), 2);
});

test('the lists: open ones first, closed ones apart, search in subject, name, unique ID and number', async () => {
  const [a, b, c] = [await open('Apple'), await open('Banana', 2), await open('Cherry')];
  await team('POST', `/${b}/messages`, { ticketText: 'x' });
  await team('POST', `/${a}/close`);
  const list = async (q: string) => { const { json } = await team('GET', `?${q}`); assert.equal(json.total, json.items.length); return json.items.map((t: any) => t.id); };
  assert.deepEqual([await list('status=active'), await list('status=closed'), await list('q=banan'), await list('q=N2'), await list(`q=${encodeURIComponent('U=')}`), await list(`q=%23${c}`), await list('q=nothing')], [[c, b], [a], [b], [b], [a, c], [c], []]);
  assert.deepEqual((await team('GET', '', undefined, ADMIN, 2)).json, { items: [], total: 0 });
});

test('the change log says who answered which ticket, not what was written', async () => {
  const id = await open('SECRETSUBJECT');
  await flushChangeLog(prisma);
  await prisma.uiChangeLog.deleteMany();
  await team('POST', `/${id}/messages`, { ticketText: 'SECRETANSWER' });
  await team('POST', `/${id}/close`);
  await new Promise((r) => setTimeout(r, 50));
  await flushChangeLog(prisma);
  const entries = await prisma.uiChangeLog.findMany({ orderBy: { id: 'asc' } });
  assert.deepEqual(entries.map((e) => [e.username, e.area, e.targetId]), [['testmod', 'tickets', String(id)], ['testmod', 'tickets', String(id)]]);
  assert.ok(!JSON.stringify(entries).includes('SECRET'));
});

test('closed ones are deleted after the days the virtual server is set to; open ones never', async () => {
  const [a, b, c] = [await open('a'), await open('b'), await open('c', 3)];
  for (const [id, days] of [[a, 40], [c, 40]]) await prisma.portalTicket.update({ where: { id }, data: { status: 'closed', closedAt: new Date(Date.now() - days * DAY), updatedAt: new Date(Date.now() - days * DAY) } });
  await prisma.portalTicket.update({ where: { id: b }, data: { createdAt: new Date(0), updatedAt: new Date(0) } });
  assert.equal(await pruneTickets(prisma), 0, '365 days unless set');
  await settings({ deleteClosedDays: 30 });
  assert.equal(await pruneTickets(prisma), 1);
  assert.deepEqual((await prisma.portalTicket.findMany({ orderBy: { id: 'asc' } })).map((t) => t.id), [b, c]);

  const s = (deleteClosedDays?: number, enabled = true) => ({ ...portalDefaults(), features: { tickets: { enabled, groups: [], deleteClosedDays } } }) as PortalSettings;
  for (const bad of [0, 1.5, 3651, -1]) assert.notEqual(portalSettingsProblem(s(bad)), null, String(bad));
  for (const good of [1, 3650, undefined]) assert.equal(portalSettingsProblem(s(good)), null, String(good));
  assert.equal(normalizePortalSettings(s(30)).features.tickets!.deleteClosedDays, 30);
});

test('a client deleted from TeamSpeak takes its tickets of this virtual server along', async () => {
  await open('a'); const [b, c] = [await open('b', 2), await open('c', 3)];
  assert.equal((await request('/servers/1/vs/1/clients/database/delete', 'POST', ADMIN, { cldbids: [5] })).status, 200);
  assert.deepEqual((await prisma.portalTicket.findMany({ orderBy: { id: 'asc' } })).map((t) => t.id), [b, c]);
});
