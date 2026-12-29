// The portal function "Own channel" (#706) through the real portal sign-in and rights check, on a real
// database and against a TeamSpeak stand-in that answers like beta15 (measured), and the job for empty ones.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { portalChannelProblem, portalDefaults, portalSettingsProblem, normalizePortalSettings, type PortalSettings } from '@ts6/common';
import { PrismaClient } from '../generated/prisma/client.js';
import { TSApiError, errorHandler } from '../middleware/error-handler.js';
import { flushChangeLog } from '../utils/change-log.js';
import { signPortalAccess } from '../utils/portal-auth.js';
import { followDeployedChannels, lastUse, portalChannelPass } from '../utils/portal-channels.js';
import { freshDatabase } from './bot-routes.test-helpers.js';
import { portalErrors, portalRoutes } from './portal.routes.js';
import { portalChannelLimiter } from './portal-channel.routes.js';

const DAY = 86_400_000;
const PARENT = 100, GROUP = 36;
interface Ch { cid: number; pid: number; channel_name: string; channel_topic: string; password: string; total_clients: number; seconds_empty: number; uid: string }
let channels: Ch[];
let nextCid: number;
let uptime: number;
let bareOk: boolean;
let answerLost: boolean;
let fail: Record<string, TSApiError>;
const writes: Array<{ via: string; command: string; params: any }> = [];

const add = (c: Partial<Ch>) => { const cid = nextCid++; channels.push({ cid, pid: 0, channel_name: `c${cid}`, channel_topic: '', password: '', total_clients: 0, seconds_empty: 0, uid: `uid-${cid}`, ...c }); return cid; };
const below = (cid: number): Ch[] => channels.filter((c) => c.pid === cid).flatMap((c) => [c, ...below(c.cid)]);
const tsClient = (via: string) => {
  const write = async (_sid: number, command: string, params: any) => {
    writes.push({ via, command, params });
    if (fail[command]) throw fail[command];
    const channel = channels.find((c) => c.cid === Number(params.cid));
    if (command === 'channelcreate') {
      if (channels.some((c) => c.pid === params.cpid && c.channel_name === params.channel_name)) throw new TSApiError(771, 'channel name is already in use');
      const cid = add({ pid: params.cpid, channel_name: params.channel_name, channel_topic: params.channel_topic ?? '', password: params.channel_password ?? '' });
      if (answerLost) throw new TSApiError(-1, 'no answer', undefined, 'ECONNABORTED');
      return bareOk ? { status: { code: 0, message: 'ok' } } : [{ cid: String(cid) }];
    }
    if (!channel) throw new TSApiError(768, 'invalid channelID');
    if (command === 'channeledit') Object.assign(channel, params, 'channel_password' in params ? { password: params.channel_password } : {});
    if (command === 'channeldelete') {
      const gone = [channel, ...below(channel.cid)];
      if (!params.force && gone.some((c) => c.total_clients > 0)) throw new TSApiError(772, 'channel not empty');
      channels = channels.filter((c) => !gone.includes(c));
    }
    return [];
  };
  return {
    executePost: write,
    executeJsonBody: write,
    execute: async (_sid: number, command: string, params: any = {}) => {
      if (fail[command]) throw fail[command];
      if (command === 'channellist') return channels.map((c) => ({ ...c, cid: String(c.cid), pid: String(c.pid), total_clients: String(c.total_clients), seconds_empty: String(c.seconds_empty), channel_flag_password: c.password ? '1' : '0' }));
      if (command === 'channelinfo') {
        const channel = channels.find((c) => c.cid === params.cid);
        if (!channel) throw new TSApiError(768, 'invalid channelID');
        return [{ channel_unique_identifier: channel.uid }];
      }
      if (command === 'serverinfo') return [{ virtualserver_uptime: String(uptime) }];
      if (command === 'serverlist') return [{ virtualserver_id: '1', virtualserver_status: 'online', virtualserver_uptime: String(uptime) }];
      if (command === 'clientgetdbidfromuid') return [{ cluid: params.cluid, cldbid: '77' }];
      if (command === 'servergroupsbyclientid') return [{ sgid: '6', name: 'Guest' }];
      return [];
    },
  };
};
const main = tsClient('main'), bot = tsClient('bot');
const pool: any = { tryGetClient: () => main, getClient: () => main, getBotClient: () => bot };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-own-channel-'));
let prisma: PrismaClient;
const app = express();
app.use(express.json());
app.locals.connectionPool = pool;
app.use('/api/portal', portalRoutes, portalErrors);
app.use(errorHandler);
const server = app.listen(0);
await new Promise((r) => server.once('listening', r));

before(async () => {
  const file = path.join(dir, 'ts6webui.db');
  freshDatabase(file).close();
  prisma = app.locals.prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });
  for (const [id, uid] of [[1, 'U='], [2, 'V=']] as const) await prisma.portalUser.create({ data: { id, serverConfigId: 1, sid: 1, uid, cldbid: 4 + id, nickname: `N${id}` } });
});
after(async () => { server.close(); await prisma.$disconnect(); fs.rmSync(dir, { recursive: true, force: true }); });

async function settings(channel: Record<string, unknown> = {}, over: Partial<PortalSettings> = {}) {
  const value = JSON.stringify({ ...portalDefaults(), enabled: true, features: { channel: { enabled: true, groups: [], parentChannelId: PARENT, channelGroupId: GROUP, deleteEmptyDays: 0, ...channel } }, ...over });
  await prisma.portalSettings.upsert({ where: { serverConfigId_sid: { serverConfigId: 1, sid: 1 } }, create: { serverConfigId: 1, sid: 1, settings: value }, update: { settings: value } });
}
beforeEach(async () => {
  channels = []; nextCid = 100; uptime = 1_000_000; bareOk = false; answerLost = false; fail = {};
  add({ channel_name: 'Rooms' });
  writes.length = 0;
  (portalChannelLimiter as any).hits.clear();
  await flushChangeLog(prisma);
  await prisma.portalChannel.deleteMany();
  await prisma.uiChangeLog.deleteMany();
  await settings();
});

async function call(method: string, body?: unknown, { query = '', user = 1 } = {}) {
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/portal/channel${query}`, {
    method,
    headers: { ...(user ? { authorization: `Bearer ${signPortalAccess({ id: user, serverConfigId: 1, sid: 1 })}` } : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}
const own = () => prisma.portalChannel.findFirst({ where: { uid: 'U=' } });
const log = async () => { await new Promise((r) => setTimeout(r, 50)); await flushChangeLog(prisma); return prisma.uiChangeLog.findMany({ orderBy: { id: 'asc' } }); };

test('switched off 404, not signed in 401, not for this group 403', async () => {
  await settings({ enabled: false });
  for (const m of ['GET', 'POST', 'PUT', 'DELETE']) assert.equal((await call(m, m === 'GET' ? undefined : { name: 'x' })).status, 404, m);
  await settings({ groups: [77] });
  assert.equal((await call('GET')).status, 403);
  assert.equal((await call('GET', undefined, { user: 0 })).status, 401);
  assert.equal(writes.length, 0);
});

test('create, see, change and delete it: through the Bot Identity, with the channel group, the password never in the log', async () => {
  assert.deepEqual((await call('GET')).body, { channel: null, parentName: 'Rooms', deleteEmptyDays: 0 });
  const created = await call('POST', { name: '  Höhle ', topic: 'Hi', password: 'geheim' });
  assert.equal(created.status, 204, created.text);
  assert.deepEqual(writes, [
    { via: 'bot', command: 'channelcreate', params: { channel_name: 'Höhle', channel_topic: 'Hi', channel_password: 'geheim', cpid: PARENT, channel_flag_permanent: 1 } },
    { via: 'bot', command: 'setclientchannelgroup', params: { cgid: GROUP, cid: 101, cldbid: 5 } },
  ]);
  assert.deepEqual((await call('GET')).body.channel, { name: 'Höhle', topic: 'Hi', hasPassword: true, people: 0, deletedAt: null });
  assert.equal((await call('GET', undefined, { user: 2 })).body.channel, null, 'somebody else does not see it');

  assert.equal((await call('PUT', { topic: '', password: '' })).status, 204);
  assert.deepEqual(writes.at(-1)!.params, { cid: 101, channel_topic: '', channel_password: '' }, 'the name was not sent');
  assert.deepEqual((await call('GET')).body.channel, { name: 'Höhle', topic: '', hasPassword: false, people: 0, deletedAt: null });

  assert.equal((await call('DELETE')).status, 204);
  assert.deepEqual(channels.map((c) => c.cid), [PARENT]);
  assert.equal(await own(), null);
  assert.equal((await call('DELETE')).body.code, 'CHANNEL_GONE');

  const entries = await log();
  assert.deepEqual(entries.map((e) => [e.method, e.targetId, e.httpStatus, e.body]), [
    ['POST', '101', 204, '{"channel":"Höhle","topic":"Hi","passwordSet":true}'],
    ['PUT', '101', 204, '{"topic":"","passwordSet":false}'],
    ['DELETE', '101', 204, '{"channel":"Höhle","people":0}'],
    ['DELETE', null, 409, '{}'],
  ]);
  assert.ok(!JSON.stringify(entries).includes('geheim'));
});

test('one per identity, also for two requests at once; after it was deleted in TeamSpeak a new one is possible', async () => {
  const both = await Promise.all([call('POST', { name: 'A' }), call('POST', { name: 'B' })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [204, 409]);
  assert.equal(both.find((r) => r.status === 409)!.body.code, 'CHANNEL_EXISTS');
  assert.equal((await call('POST', { name: 'C' }, { user: 2 })).status, 204, 'positive control: another identity');
  channels = channels.filter((c) => c.cid === PARENT);
  assert.equal((await call('GET')).body.channel, null);
  assert.equal((await call('POST', { name: 'D' })).status, 204);
  assert.equal((await call('GET')).body.channel.name, 'D');
});

test('its id now belongs to another channel: that one is neither shown nor touched', async () => {
  await call('POST', { name: 'Mine' });
  channels.find((c) => c.cid === 101)!.uid = 'another';
  assert.equal((await call('GET')).body.channel, null);
  assert.equal((await call('PUT', { name: 'X' })).body.code, 'CHANNEL_GONE');
  assert.equal((await call('DELETE', undefined, { query: '?people=9' })).body.code, 'CHANNEL_GONE');
  assert.ok(channels.some((c) => c.cid === 101 && c.channel_name === 'Mine'));
  // An entry switched to a restored channel has no identifier yet and takes that channel's.
  await prisma.portalChannel.updateMany({ data: { channelUid: '' } });
  fail.setclientchannelgroup = new TSApiError(2560, 'invalid group ID');
  assert.equal((await call('GET')).body.channel.name, 'Mine');
  assert.equal((await own())!.channelUid, '', 'the group was refused: tried again next time');
  delete fail.setclientchannelgroup;
  assert.equal((await call('GET')).body.channel.name, 'Mine');
  assert.equal((await own())!.channelUid, 'another');
  assert.deepEqual(writes.at(-1), { via: 'bot', command: 'setclientchannelgroup', params: { cgid: GROUP, cid: 101, cldbid: 5 } }, 'the restored channel is new: its owner gets the group again');
  const before = writes.length;
  await call('GET');
  assert.equal(writes.length, before, 'once');
});

test('a bare "ok" without the id: found by its name', async () => {
  bareOk = true;
  assert.equal((await call('POST', { name: 'Quiet' })).status, 204);
  assert.equal((await own())!.cid, 101);
});

test('the answer to creating it got lost: nothing is deleted on a guess, the channel may be somebody else\'s', async () => {
  answerLost = true;
  assert.equal((await call('POST', { name: 'Lost' })).status, 503);
  assert.deepEqual(writes.map((w) => w.command), ['channelcreate']);
  assert.equal(await own(), null);
});

test('a snapshot gives every channel and client a new id: the entries follow by the unique identifiers', async () => {
  await call('POST', { name: 'Mine' });
  const mine = channels.find((c) => c.cid === 101)!;
  mine.cid = 500;
  add({ channel_name: 'Else' });
  await prisma.portalRefreshToken.create({ data: { portalUserId: 1, tokenHash: 'signed-in', family: 'f', expiresAt: new Date(Date.now() + 1e6) } });
  // 499 was deleted since: that one alone is skipped.
  await followDeployedChannels(prisma, main as any, 1, 1, [499, ...channels.map((c) => c.cid)].map((ncid) => ({ ocid: 0, ncid })));
  const { cid, cldbid } = (await own())!;
  assert.deepEqual([cid, cldbid], [500, 77]);
  assert.deepEqual((await prisma.portalUser.findMany({ orderBy: { id: 'asc' } })).map((u) => u.cldbid), [77, 6], 'also for whoever is signed in');
  await prisma.portalUser.update({ where: { id: 1 }, data: { cldbid: 5 } });
  assert.equal((await call('GET')).body.channel.name, 'Mine');
});

test('the channel group cannot be given: no channel is left behind, and the reason is named', async () => {
  fail.setclientchannelgroup = new TSApiError(2560, 'invalid group ID');
  const r = await call('POST', { name: 'Half' });
  assert.deepEqual([r.status, r.body.code], [409, 'CHANNEL_NOT_SET_UP']);
  assert.deepEqual(channels.map((c) => c.cid), [PARENT]);
  assert.equal(await own(), null);
});

test('TeamSpeak\'s refusals reach the visitor as their real reason', async () => {
  add({ pid: PARENT, channel_name: 'Taken' });
  assert.equal((await call('POST', { name: 'Taken' })).body.code, 'CHANNEL_NAME_TAKEN');
  fail.channelcreate = new TSApiError(2568, 'insufficient client permissions', 'b_channel_create_permanent');
  const power = await call('POST', { name: 'A' });
  assert.equal(power.body.code, 'CHANNEL_POWER');
  assert.ok(!power.text.includes('b_channel'));
  fail.channelcreate = new TSApiError(777, 'something else');
  const other = await call('POST', { name: 'A' });
  assert.deepEqual([other.status, other.body.code, other.body.details], [409, 'CHANNEL_REFUSED', 'something else']);
  fail = {};
  await settings({ parentChannelId: 999 });
  assert.equal((await call('GET')).body.parentName, null);
  assert.equal((await call('POST', { name: 'A' })).body.code, 'CHANNEL_NOT_SET_UP');
  fail.channellist = new TSApiError(-1, 'connect ECONNREFUSED 10.9.8.7:10080');
  const down = await call('GET');
  assert.equal(down.status, 503);
  assert.ok(!down.text.includes('10.9.8.7'));
});

test('with people in it (also below it) it is only deleted when their number was confirmed', async () => {
  await call('POST', { name: 'Full' });
  add({ pid: 101, total_clients: 2 });
  assert.equal((await call('GET')).body.channel.people, 2);
  for (const query of ['', '?people=1', '?people=x']) assert.equal((await call('DELETE', undefined, { query })).body.code, 'CHANNEL_OCCUPIED', query);
  assert.equal((await call('DELETE', undefined, { query: '?people=2' })).status, 204);
  assert.deepEqual(channels.map((c) => c.cid), [PARENT]);
});

test('input is checked before TeamSpeak is asked; too many changes 429', async () => {
  for (const body of [{}, { name: ' ' }, { name: 'a'.repeat(41) }, { name: 5 }, { name: 'a\nb' }, { name: 'a', topic: 'ü'.repeat(128) }, { name: 'a', password: 'p'.repeat(101) }]) {
    const r = await call('POST', body);
    assert.deepEqual([r.status, r.body.code], [400, 'CHANNEL_INVALID'], JSON.stringify(body).slice(0, 40));
  }
  assert.equal(writes.length, 0);
  for (let i = 0; i < 3; i++) await call('PUT', {});
  assert.equal((await call('PUT', {})).status, 429);
  assert.equal(portalChannelProblem({ name: '😀'.repeat(40), topic: 'ü'.repeat(127) + 'a', password: '' }, true), null, 'at the limits');
  assert.equal(portalChannelProblem({ topic: '😀'.repeat(64) }, false), 'topic');
});

test('settings: a switched-on function needs its channel and group, the extras survive storing', () => {
  const s = (c: object) => ({ ...portalDefaults(), features: { channel: { enabled: true, groups: [], parentChannelId: 1, channelGroupId: 2, deleteEmptyDays: 30, ...c } } }) as PortalSettings;
  assert.equal(portalSettingsProblem(s({})), null);
  assert.deepEqual(normalizePortalSettings(s({})).features.channel, s({}).features.channel);
  for (const bad of [{ parentChannelId: 0 }, { channelGroupId: 0 }, { deleteEmptyDays: 366 }, { deleteEmptyDays: 1.5 }]) assert.notEqual(portalSettingsProblem(s(bad)), null, JSON.stringify(bad));
  assert.equal(portalSettingsProblem(s({ enabled: false, parentChannelId: 0, channelGroupId: 0 })), null);
});

test('last use: what TeamSpeak saw since its start, else what was stored', () => {
  const now = new Date('2026-12-29T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const HOUR = 3_600_000;
  const row = { lastUsedAt: ago(20 * DAY), checkedAt: ago(600_000) };
  assert.deepEqual(lastUse(row, -1, 5 * 86_400, now), now, 'somebody is in it');
  assert.deepEqual(lastUse(row, 3600, 5 * 86_400, now), ago(HOUR), 'left an hour ago');
  assert.deepEqual(lastUse(row, 5 * 86_400, 5 * 86_400, now), row.lastUsedAt, 'nobody since the start: the start is no use');
  assert.deepEqual(lastUse({ ...row, checkedAt: ago(9 * DAY) }, 5 * 86_400, 5 * 86_400, now), ago(5 * DAY), 'nobody watched before the start: counted from it');
});

test('the job deletes a channel empty for too long, logs it as "system", and keeps every other one', async () => {
  await settings({ deleteEmptyDays: 30 });
  await call('POST', { name: 'Old' });
  await call('POST', { name: 'New' }, { user: 2 });
  const old = channels.find((c) => c.channel_name === 'Old')!;
  await prisma.portalChannel.updateMany({ where: { uid: 'U=' }, data: { lastUsedAt: new Date(Date.now() - 31 * DAY) } });
  for (const c of channels) c.seconds_empty = uptime;

  // Not while somebody is in it, not when joined just now (772), not with the function off, not a foreign channel.
  old.seconds_empty = -1;
  assert.equal((await call('GET')).body.channel.deletedAt, null);
  old.seconds_empty = uptime;
  old.total_clients = 1;
  await portalChannelPass(prisma, pool);
  old.total_clients = 0;
  await settings({ deleteEmptyDays: 30, enabled: false });
  await portalChannelPass(prisma, pool);
  await settings({ deleteEmptyDays: 30 });
  old.uid = 'another';
  await portalChannelPass(prisma, pool);
  old.uid = (await own())!.channelUid;
  assert.ok(channels.includes(old));

  // Not while a channel below it was used lately, nor with somebody else's own channel below it.
  const childCid = add({ pid: old.cid, seconds_empty: 60 });
  const child = channels.find((c) => c.cid === childCid)!;
  await portalChannelPass(prisma, pool);
  assert.ok(channels.includes(old));
  await prisma.portalChannel.updateMany({ where: { uid: 'U=' }, data: { lastUsedAt: new Date(Date.now() - 31 * DAY) } });
  child.seconds_empty = uptime;
  const { cid } = (await prisma.portalChannel.findFirstOrThrow({ where: { uid: 'V=' } }));
  await prisma.portalChannel.updateMany({ where: { uid: 'V=' }, data: { cid: child.cid } });
  await portalChannelPass(prisma, pool);
  assert.ok(channels.includes(old));
  assert.equal((await call('GET')).body.channel.deletedAt, null);
  await prisma.portalChannel.updateMany({ where: { uid: 'V=' }, data: { cid } });

  assert.ok(new Date((await call('GET')).body.channel.deletedAt) < new Date(), 'due');
  await portalChannelPass(prisma, pool);
  assert.deepEqual(channels.map((c) => c.channel_name), ['Rooms', 'New']);
  assert.equal(await own(), null);
  const last = (await log()).at(-1)!;
  assert.deepEqual([last.username, last.method, last.area, last.targetId, JSON.parse(last.body!)], ['system', 'DELETE', 'portal', String(old.cid), { channel: 'Old', owner: 'N1', uid: 'U=', emptyDays: 30 }]);

  // Deleted in TeamSpeak by somebody: the entry stays for a restore.
  channels = channels.filter((c) => c.channel_name === 'Rooms');
  await portalChannelPass(prisma, pool);
  assert.equal(await prisma.portalChannel.count(), 1);
});

test('one own channel TeamSpeak refuses to delete does not hold up the next one', async () => {
  await settings({ deleteEmptyDays: 30 });
  await call('POST', { name: 'A' });
  await call('POST', { name: 'B' }, { user: 2 });
  await prisma.portalChannel.updateMany({ data: { lastUsedAt: new Date(Date.now() - 31 * DAY) } });
  for (const c of channels) c.seconds_empty = uptime;
  const { executePost } = bot;
  bot.executePost = async (sid, command, params) => { if (command === 'channeldelete' && params.cid === 101) throw new TSApiError(2568, 'insufficient client permissions'); return executePost(sid, command, params); };
  await portalChannelPass(prisma, pool);
  bot.executePost = executePost;
  assert.deepEqual(channels.map((c) => c.channel_name), ['Rooms', 'A']);
});
