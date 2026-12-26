import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { USER_AVATAR_MAX_BYTES } from '@ts6/common';
import { PrismaClient } from '../generated/prisma/client.js';
import { config } from '../config.js';
import { encrypt } from '../utils/crypto.js';
import { flushChangeLog } from '../utils/change-log.js';
import { withAvatars } from '../utils/user-avatar.js';
import { generateTotpSecret, hashRecoveryCode } from '../utils/totp.js';
import { freshDatabase } from './bot-routes.test-helpers.js';

// The profile pictures (#679) through the real app: login check, change log, role gates and a real SQLite database.
// See change-log-policy.test.ts: importing the app creates the music folders at MUSIC_DIR.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-user-avatars-'));
process.env.MUSIC_DIR ??= dir;
const { createApp } = await import('../app.js');

const dbFile = path.join(dir, 'ts6webui.db');
freshDatabase(dbFile).close();
const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbFile}` }) });
const passwordHash = await bcrypt.hash('TestPassword1', 4);
// User 2 (bot operator) comes with the helper.
await prisma.user.createMany({
  data: [
    { id: 1, username: 'testadmin', displayName: 'Admin', role: 'admin', passwordHash },
    { id: 3, username: 'testviewer', displayName: 'Viewer', role: 'viewer', passwordHash },
  ],
});
const app = createApp();
app.locals.prisma = prisma;
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
after(async () => {
  server.close();
  await prisma.$disconnect();
  fs.rmSync(dir, { recursive: true, force: true });
});

const tokenOf = (id: number, role: string) => jwt.sign({ id, username: `user${id}`, role }, config.jwtSecret, { algorithm: 'HS256' });
const ADMIN = tokenOf(1, 'admin');
const OPERATOR = tokenOf(2, 'bot-operator');
const VIEWER = tokenOf(3, 'viewer');

async function call(method: string, url: string, token?: string, body?: unknown) {
  const form = body instanceof FormData;
  const res = await fetch(base + url, {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && !form && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : form ? body : JSON.stringify(body),
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  let json: any = null;
  try { json = JSON.parse(bytes.toString()); } catch { /* a picture or nothing */ }
  return { status: res.status, headers: res.headers, bytes, json, text: bytes.toString('latin1') };
}
/** What the browser claims about the file never counts, so it always claims the same. */
const upload = (url: string, token: string, data: Buffer) => {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(data)], { type: 'image/png' }), 'me.png');
  return call('PUT', url, token, form);
};

const MARKER = 'PICTUREBYTES';
/** A header that declares the size, then a marker to look for, filled up to `length` bytes. */
function png(length = 200, width = 100, height = 100): Buffer {
  const data = Buffer.alloc(length);
  data.write('89504e470d0a1a0a0000000d49484452', 0, 'hex');
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  data.write(MARKER, 40);
  return data;
}
const JPEG = Buffer.from('ffd8ffc0001108006400640301220002110103110100', 'hex');
const WEBP = Buffer.concat([Buffer.from('RIFF\x20\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0', 'latin1'), Buffer.from([99, 0, 0, 99, 0, 0])]);
const GIF = Buffer.from('47494638396164006400000000003b00', 'hex');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

test('only PNG, JPEG and WebP by content, up to exactly 1 MB; a refused file leaves the picture alone', async () => {
  for (const [data, type] of [[png(), 'image/png'], [JPEG, 'image/jpeg'], [WEBP, 'image/webp'], [png(USER_AVATAR_MAX_BYTES), 'image/png']] as const) {
    const saved = await upload('/auth/avatar', VIEWER, data);
    assert.equal(saved.status, 200, saved.text);
    const got = await call('GET', `/user-avatars/3/${saved.json.avatarVersion}`, OPERATOR);
    assert.equal(got.headers.get('content-type'), type);
    assert.ok(got.bytes.equals(data), type);
  }
  const before = await prisma.userAvatar.findUniqueOrThrow({ where: { userId: 3 } });
  for (const [data, status, code, details] of [
    [png(USER_AVATAR_MAX_BYTES + 1), 413, 'AVATAR_TOO_LARGE', undefined],
    [SVG, 400, 'AVATAR_TYPE', 'SVG'],
    [GIF, 400, 'AVATAR_TYPE', 'GIF'],
    [Buffer.from('just text'), 400, 'AVATAR_UNREADABLE', undefined],
    [Buffer.alloc(0), 400, 'AVATAR_UNREADABLE', undefined],
    [png(200, 30000, 30000), 400, 'AVATAR_TOO_MANY_PIXELS', '30000 x 30000'],
  ] as const) {
    for (const url of ['/auth/avatar', '/users/3/avatar']) {
      const refused = await upload(url, url === '/auth/avatar' ? VIEWER : ADMIN, data);
      assert.deepEqual([refused.status, refused.json.code, refused.json.details], [status, code, details], refused.text);
    }
  }
  assert.equal((await call('PUT', '/auth/avatar', VIEWER, {})).status, 400, 'no file at all');
  const withText = new FormData();
  withText.append('note', 'x');
  withText.append('file', new Blob([new Uint8Array(png())]), 'me.png');
  assert.equal((await call('PUT', '/auth/avatar', VIEWER, withText)).json.code, 'LIMIT_FIELD_COUNT', 'text fields would pile up in memory');
  assert.deepEqual(await prisma.userAvatar.findUniqueOrThrow({ where: { userId: 3 } }), before);
});

test('everybody changes their own picture, only an admin changes that of others', async () => {
  for (const [token, url] of [[OPERATOR, '/users/3/avatar'], [VIEWER, '/users/1/avatar'], [VIEWER, '/users/3/avatar']]) {
    assert.equal((await upload(url, token, png())).status, 403, url);
    assert.equal((await call('DELETE', url, token)).status, 403, url);
  }
  assert.equal((await call('DELETE', '/auth/avatar')).status, 401);
  assert.equal(await prisma.userAvatar.count({ where: { userId: 3 } }), 1);
  assert.equal((await upload('/users/2/avatar', ADMIN, JPEG)).status, 200);
  assert.equal((await call('DELETE', '/users/2/avatar', ADMIN)).status, 204);
  assert.equal((await call('DELETE', '/users/2/avatar', ADMIN)).status, 204, 'nothing left to remove');
  assert.equal(await prisma.userAvatar.count({ where: { userId: 2 } }), 0);
  for (const id of ['99', 'abc', '9'.repeat(23)]) {
    assert.equal((await upload(`/users/${id}/avatar`, ADMIN, png())).status, 404, id);
    assert.equal((await call('DELETE', `/users/${id}/avatar`, ADMIN)).status, 404, id);
  }
});

test('the picture needs a login, keeps the security headers and does not tell which accounts exist', async () => {
  const { json: { avatarVersion } } = await upload('/auth/avatar', VIEWER, png());
  const url = `/user-avatars/3/${avatarVersion}`;
  assert.equal((await call('GET', url)).status, 401);
  assert.equal((await call('GET', `${url}?token=${VIEWER}`)).status, 401);
  const got = await call('GET', url, OPERATOR);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(got.headers.get('cross-origin-resource-policy'), 'same-origin');
  // An outdated address gets the current picture, but may not be kept
  assert.equal((await call('GET', '/user-avatars/3/1', OPERATOR)).headers.get('cache-control'), 'private, no-cache');
  const [without, unknown] = [await call('GET', `/user-avatars/2/${avatarVersion}`, VIEWER), await call('GET', `/user-avatars/99/${avatarVersion}`, VIEWER)];
  assert.equal(without.status, 404);
  assert.deepEqual([unknown.status, unknown.text], [without.status, without.text]);
  assert.equal((await call('GET', `/user-avatars/${'9'.repeat(23)}/1`, VIEWER)).text, without.text);
});

test('avatarVersion comes with every login answer, /auth/me and the user list, the picture with none', async () => {
  const credentials = { username: 'testviewer', password: 'TestPassword1' };
  const answers = async () => {
    const list = await call('GET', '/users', ADMIN);
    return [await call('POST', '/auth/login', undefined, credentials), await call('GET', '/auth/me', VIEWER), { text: list.text, json: { user: list.json.find((u: any) => u.id === 3) } }];
  };
  const versions = async () => (await answers()).map((a) => {
    assert.ok(!a.text.includes(MARKER) && !('avatar' in a.json.user), a.text);
    return a.json.user.avatarVersion;
  });
  const first = (await upload('/auth/avatar', VIEWER, png())).json.avatarVersion;
  assert.deepEqual(await versions(), [first, first, first]);
  const second = (await upload('/users/3/avatar', ADMIN, png())).json.avatarVersion;
  assert.ok(second > first);
  assert.deepEqual(await versions(), [second, second, second]);

  // The two answers of a sign-in with a second factor
  await prisma.user.update({ where: { id: 3 }, data: { totpEnabled: true, totpSecret: encrypt(generateTotpSecret()) } });
  await prisma.recoveryCode.create({ data: { userId: 3, codeHash: await hashRecoveryCode('abc-def') } });
  const { ticket } = (await call('POST', '/auth/login', undefined, credentials)).json;
  const verified = (await call('POST', '/auth/login/verify-totp', undefined, { ticket, code: 'abc-def', rememberDevice: true })).json;
  assert.equal(verified.user.avatarVersion, second);
  assert.equal((await call('POST', '/auth/login', undefined, { ...credentials, deviceToken: verified.deviceToken })).json.user.avatarVersion, second);
  await prisma.user.update({ where: { id: 3 }, data: { totpEnabled: false, totpSecret: null } });

  assert.equal((await call('DELETE', '/auth/avatar', VIEWER)).status, 204);
  assert.deepEqual(await versions(), [null, null, null]);
});

test('the change log names who changed whose picture, without the picture', async () => {
  await flushChangeLog(prisma);
  await prisma.uiChangeLog.deleteMany();
  await upload('/auth/avatar', VIEWER, png());
  await upload('/users/3/avatar', ADMIN, png());
  await upload('/users/3/avatar', ADMIN, SVG);
  await call('DELETE', '/users/3/avatar', ADMIN);
  await call('DELETE', '/auth/avatar', VIEWER);
  // Written once the answer is out
  let rows: Awaited<ReturnType<typeof prisma.uiChangeLog.findMany>> = [];
  for (let i = 0; i < 100 && (rows.length < 5 || rows.some((r) => r.status === 'pending')); i++) {
    await new Promise((r) => { setTimeout(r, 20); });
    await flushChangeLog(prisma);
    rows = await prisma.uiChangeLog.findMany({ orderBy: { createdAt: 'asc' } });
  }
  assert.deepEqual(rows.map((r) => [r.userId, r.method, r.area, r.routePattern, r.targetId, r.status, r.body, r.changes]), [
    [3, 'PUT', 'auth', '/auth/avatar', null, 'ok', null, null],
    [1, 'PUT', 'users', '/users/:id/avatar', '3', 'ok', null, null],
    [1, 'PUT', 'users', '/users/:id/avatar', '3', 'error', null, null],
    [1, 'DELETE', 'users', '/users/:id/avatar', '3', 'ok', null, null],
    [3, 'DELETE', 'auth', '/auth/avatar', null, 'ok', null, null],
  ]);
  assert.ok(!JSON.stringify(rows).includes(MARKER));
});

test('rows that name a user get the picture by id, or by the name of an account older than the row', async () => {
  const { json: { avatarVersion } } = await upload('/auth/avatar', VIEWER, png());
  await prisma.user.update({ where: { id: 3 }, data: { createdAt: new Date('2026-03-01T00:00:00Z') } });
  let queries = 0;
  const counting = { userAvatar: { findMany: (args: any) => { queries++; return prisma.userAvatar.findMany(args); } } } as unknown as PrismaClient;
  const viewer = { userId: 3, version: avatarVersion };

  const ids = [{ id: 3 }, { id: 2 }, { id: null }, { id: 99 }, ...Array.from({ length: 50 }, () => ({ id: 3 }))];
  const byId = await withAvatars(counting, ids, (r) => r);
  assert.equal(queries, 1);
  assert.deepEqual(byId[0], { id: 3, userAvatar: viewer });
  assert.deepEqual(byId.at(-1), { id: 3, userAvatar: viewer });
  // No picture, a deleted account, an id that no account has: the very same row
  for (const i of [1, 2, 3]) assert.equal(byId[i], ids[i]);
  assert.ok(!('userAvatar' in ids[0]), 'the row of the caller is not changed');

  const names = [
    { name: 'testviewer', at: '2026-03-01T00:00:00Z' },
    { name: 'testviewer', at: new Date('2026-04-01T00:00:00Z') },
    { name: 'testviewer', at: '2026-02-28T23:59:59Z' }, // somebody else had the name back then
    { name: 'testviewer', at: null },
    { name: 'Viewer', at: '2026-04-01T00:00:00Z' }, // the display name
    { name: 'testadmin', at: '2099-01-01T00:00:00Z' },
    { name: null, at: '2026-04-01T00:00:00Z' },
  ];
  const byName = await withAvatars(counting, names, (r) => r);
  assert.equal(queries, 2);
  assert.deepEqual(byName.map((r) => r.userAvatar), [viewer, viewer, undefined, undefined, undefined, undefined, undefined]);
  assert.ok(!JSON.stringify([byId, byName]).includes(MARKER));

  await withAvatars(counting, [{ id: null }], (r) => r);
  assert.equal(queries, 2, 'nobody to look for');
});

test('the lists say whose picture belongs to a name only where they give the name', async () => {
  const { json: { avatarVersion } } = await upload('/auth/avatar', VIEWER, png());
  const viewer = { userId: 3, version: avatarVersion };
  const now = new Date();

  await prisma.userServerAccess.create({ data: { userId: 3, serverConfigId: 1, allVirtualServers: true } });
  const queue = await prisma.supportQueue.create({ data: { serverConfigId: 1, sid: 1, channelId: 5, settings: '{}' } });
  await prisma.supportCase.create({ data: { queueId: queue.id, clientUid: 'uid', cldbid: 7, nickname: 'Guest', state: 'done', actedBy: 'testviewer', takenAt: now, endedAt: now } });
  const history = '/servers/1/vs/1/support-queue/history';
  assert.deepEqual((await call('GET', history, ADMIN)).json[0].userAvatar, viewer);
  const [hidden] = (await call('GET', history, VIEWER)).json;
  assert.deepEqual([hidden.actedBy, 'userAvatar' in hidden], [null, false], 'the viewer does not learn who acted');

  // The music queue goes by the key: a TeamSpeak client may call itself like a user
  const queued = [{ key: 'web:3', name: 'testviewer' }, { key: 'ts:uid=', name: 'testviewer' }, { key: 'web:2', name: 'testbotop' }, undefined].map((requestedBy, i) => ({ id: String(i), requestedBy }));
  app.locals.voiceBotManager = {
    getBot: () => ({ id: 1, currentConfig: { volume: 50 }, queue: { getAll: () => queued }, serverConfigId: 1 }),
    getConnectionInfo: () => null,
    getVoteSkipStatus: () => null,
  };
  await prisma.musicBot.create({ data: { id: 1, name: 'Music', serverConfigId: 1 } });
  const state = await call('GET', '/music-bots/1/state', ADMIN);
  assert.equal(state.status, 200, state.text);
  assert.deepEqual(state.json.queue.map((i: any) => i.userAvatar), [viewer, undefined, undefined, undefined]);
  assert.ok(!('userAvatar' in queued[0]));
});

test('the picture goes with the account', async () => {
  const { json: { avatarVersion } } = await upload('/users/3/avatar', ADMIN, png());
  assert.equal((await call('GET', `/user-avatars/3/${avatarVersion}`, OPERATOR)).status, 200);
  assert.equal((await call('DELETE', '/users/3', ADMIN)).status, 204);
  assert.equal(await prisma.userAvatar.count(), 0);
  assert.equal((await call('GET', `/user-avatars/3/${avatarVersion}`, OPERATOR)).status, 404);
});
