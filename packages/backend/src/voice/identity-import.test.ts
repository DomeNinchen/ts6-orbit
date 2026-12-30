// #552: a music bot takes an imported TeamSpeak identity, shows only its unique ID and security level,
// and its level can be raised by hand. The private key never comes back out of any route.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '../generated/prisma/client.js';
import { errorHandler } from '../middleware/error-handler.js';
import { decrypt, encrypt } from '../utils/crypto.js';
import { maskChangeBody } from '../utils/change-log.js';
import { migrationNames } from '../db-migrate.js';
import { generateIdentity, parseIdentityImport, securityLevelOf, IDENTITY_IMPORT_MAX_LENGTH, type IdentityData } from './tslib/index.js';
import { improveSecurity } from './tslib/identity.js';

// Importing voice-bot creates the music folders at MUSIC_DIR, /data/music by default - a temp dir instead.
let tempMusicDir: string | null = null;
if (!process.env.MUSIC_DIR) {
  tempMusicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-identity-import-test-'));
  process.env.MUSIC_DIR = tempMusicDir;
}
after(() => { if (tempMusicDir) fs.rmSync(tempMusicDir, { recursive: true, force: true }); });
const { VoiceBotManager } = await import('./voice-bot-manager.js');
const { musicBotRoutes } = await import('../routes/music-bots.routes.js');

// --- A TeamSpeak 3 identity export, written the way the TS3 client writes it --------------------------
// Independent of identity.ts on purpose: the obfuscation key is the 128 ASCII characters (a real export,
// checked on 2026-12-16, did not read with the key taken as hex).
const TS3_KEY = Buffer.from('b9dfaa7bee6ac57ac7b65f1094a1c155e747327bc2fe5d51c512023fe54a280201004e90ad1daaae1075d53b7d571c30e063b5a62a4a017bb394833aa0983e6e', 'ascii');
const derInt = (n: bigint) => {
  let b = Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return Buffer.concat([Buffer.from([0x02, b.length]), b]);
};
function ts3Export(identity: IdentityData, publicFrom: IdentityData = identity): string {
  const jwk = publicFrom.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const big = (s: string) => BigInt('0x' + Buffer.from(s, 'base64url').toString('hex'));
  const body = Buffer.concat([Buffer.from([0x03, 0x02, 0x07, 0x80]), derInt(32n), derInt(big(jwk.x)), derInt(big(jwk.y)), derInt(identity.privateKeyBigInt)]);
  const asn = Buffer.concat([Buffer.from([0x30, body.length]), body]);
  const data = Buffer.from(asn.toString('base64'), 'ascii');
  for (let i = 0; i < Math.min(100, data.length); i++) data[i] ^= TS3_KEY[i];
  const nul = data.indexOf(0, 20);
  const hash = crypto.createHash('sha1').update(data.subarray(20, nul < 0 ? data.length : nul)).digest();
  for (let i = 0; i < 20; i++) data[i] ^= hash[i];
  return `[Identity]\r\nid=test\r\nidentity="${identity.keyOffset}V${data.toString('base64')}"\r\nnickname=test\r\nphonetic_nickname=\r\n`;
}
const valueOf = (ini: string) => ini.match(/identity="([^"]+)"/)![1];

test('a TeamSpeak identity export (.ini) and its bare identity value both import with the same unique ID and level', () => {
  const original = generateIdentity(10);
  const ini = ts3Export(original);
  for (const text of [ini, valueOf(ini), `  ${valueOf(ini)}\n`]) {
    const imported = parseIdentityImport(text);
    assert.equal(imported.uid, original.uid);
    assert.equal(imported.keyOffset, original.keyOffset);
    assert.equal(imported.privateKeyBigInt, original.privateKeyBigInt);
    assert.equal(securityLevelOf(imported), securityLevelOf(original));
    assert.ok(securityLevelOf(imported) >= 10);
  }
});

test('an export is read however its line is written, and only that line', () => {
  const original = generateIdentity(8);
  const value = valueOf(ts3Export(original));
  const read = [`identity=${value}`, `identity = "${value}" `, `\uFEFFidentity="${value}"`, `identity=" ${value} "`, `identity="${value}`, `identity=\n${value}`, `[Identity]\r\nid=me\r\n\r\nidentity="${value}"\r\nnickname=x\r\n`];
  for (const text of read) assert.equal(parseIdentityImport(text).uid, original.uid, text.replace(value, '...'));
  for (const text of [`my identity=${value}`, `identity="x\nidentity="${value}"`, `Identity=${value}`, `identity="${value}" ; note`, `identity=${value.slice(0, 20)} ${value.slice(20)}`, 'identity=', 'identity=""', 'identity']) {
    assert.throws(() => parseIdentityImport(text), /Not a TeamSpeak identity/, text.replace(value, '...'));
  }
});

test('stray quotes around the key do not matter', () => {
  const original = generateIdentity(8);
  assert.equal(parseIdentityImport(`identity=""${valueOf(ts3Export(original))}""`).uid, original.uid);
});

test('a long import that is no identity is refused at once', () => {
  const t0 = performance.now();
  for (const text of ['\n'.repeat(8000) + 'x', 'identity=' + ' '.repeat(8000) + '"x"y']) {
    assert.throws(() => parseIdentityImport(text), /Not a TeamSpeak identity/);
  }
  assert.ok(performance.now() - t0 < 1000);
});

test('anything else is refused with a message that never repeats the input', () => {
  const ini = ts3Export(generateIdentity(8));
  const damaged = valueOf(ini).replace(/V(.{10})/, 'VAAAAAAAAAA');
  const otherPublicKey = ts3Export(generateIdentity(8), generateIdentity(8));
  const cases: Array<[string, RegExp]> = [
    ['', /No identity given/],
    ['   ', /No identity given/],
    ['x'.repeat(IDENTITY_IMPORT_MAX_LENGTH + 1), /too long/],
    ['hello world', /Not a TeamSpeak identity/],
    ['[Identity]\r\nid=x\r\nnickname=x\r\n', /Not a TeamSpeak identity/],
    ['12Vnot base64!', /Not a TeamSpeak identity/],
    [damaged, /could not be read/],
    [otherPublicKey, /could not be read/],
  ];
  for (const [input, expected] of cases) {
    assert.throws(() => parseIdentityImport(input), (err: Error) => {
      assert.match(err.message, expected);
      if (input.trim().length > 8) assert.ok(!err.message.includes(input.trim().slice(0, 12)), 'the message must not quote the input');
      return true;
    });
  }
});

test('the change log masks an imported identity like any other secret', () => {
  const value = valueOf(ts3Export(generateIdentity(8)));
  const logged = maskChangeBody({ name: 'Bot', identity: value })!;
  assert.ok(!logged.includes(value.slice(0, 20)));
  assert.match(logged, /"name":"Bot"/);
});

test('raising the security level keeps the key, finds every better level on the way and stops at the target', () => {
  const identity = generateIdentity(0);
  const start = securityLevelOf(identity);
  const seen: number[] = [];
  const target = start + 4;
  const raised = { publicKeyString: identity.publicKeyString, keyOffset: identity.keyOffset };
  improveSecurity(raised, target, (level) => seen.push(level));
  assert.ok(securityLevelOf(raised) >= target);
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b));
  assert.equal(new Set(seen).size, seen.length, 'each report is a new best');
  assert.equal(seen.at(-1), securityLevelOf(raised));
});

// --- The routes, against a real database ---------------------------------------------------------------

function freshDatabase(file: string): void {
  const db = new DatabaseSync(file);
  const dir = path.resolve('prisma/migrations');
  db.exec('CREATE TABLE _prisma_migrations (migration_name TEXT, finished_at TEXT, rolled_back_at TEXT)');
  for (const m of migrationNames()) {
    db.exec(fs.readFileSync(path.join(dir, m, 'migration.sql'), 'utf8'));
    db.prepare("INSERT INTO _prisma_migrations VALUES (?, '2026-01-01', NULL)").run(m);
  }
  db.prepare("INSERT INTO TsServerConfig (id, name, host, webqueryPort, apiKey, updatedAt) VALUES (1, 'Test', '127.0.0.1', 10080, ?, '2026-01-01')").run(encrypt('k'));
  db.close();
}

test('create and replace take an imported identity; only the unique ID and level come back; raising runs one at a time', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-identity-'));
  const dbFile = path.join(dir, 'ts6webui.db');
  freshDatabase(dbFile);
  const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbFile}` }) });
  const manager = new VoiceBotManager(prisma, null as any, { tryGetClient: () => null } as any);
  let server: http.Server | undefined;
  try {
    const app = express();
    app.use(express.json());
    app.locals.prisma = prisma;
    app.locals.voiceBotManager = manager;
    app.use((req, _res, next) => { (req as any).user = { id: 1, username: 'testadmin', role: 'admin' }; next(); });
    app.use('/api/music-bots', musicBotRoutes);
    app.use(errorHandler);
    server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/music-bots`;
    const responses: string[] = [];
    const send = async (method: string, url: string, body?: unknown) => {
      const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      responses.push(text);
      return { status: res.status, body: JSON.parse(text) as any };
    };

    const first = generateIdentity(9);
    const firstIni = ts3Export(first);
    // A broken identity creates nothing
    const refused = await send('POST', '/', { name: 'Bad', serverConfigId: 1, identity: 'garbage' });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /Not a TeamSpeak identity/);
    assert.equal(refused.body.code, 'INVALID_IDENTITY', 'the panel shows its own words for it');
    assert.equal(await prisma.musicBot.count(), 0);

    const created = await send('POST', '/', { name: 'Imported', serverConfigId: 1, identity: firstIni });
    assert.equal(created.status, 201);
    const id = created.body.id;
    const detail = await send('GET', `/${id}`);
    assert.equal(detail.body.uid, first.uid);
    assert.equal(detail.body.securityLevel, securityLevelOf(first));
    assert.equal((await send('GET', '/')).body[0].securityLevel, securityLevelOf(first));
    const stored = JSON.parse(decrypt((await prisma.musicBot.findUnique({ where: { id } }))!.identityData!));
    assert.equal(stored.privateKeyBigInt, first.privateKeyBigInt.toString(), 'stored encrypted, as it was imported');

    // #675: a nickname TeamSpeak would refuse at the next connect is refused when it is saved; counted in characters, not UTF-16 units
    for (const nickname of ['', 'ab', '  ab  ', 'x'.repeat(31), '\u{1F3B5}'.repeat(2)]) {
      assert.equal((await send('PUT', `/${id}`, { nickname })).body.code, 'INVALID_NICKNAME', nickname);
      assert.equal((await send('POST', '/', { name: 'Bad', serverConfigId: 1, nickname, identity: firstIni })).body.code, 'INVALID_NICKNAME', nickname);
    }
    assert.equal(await prisma.musicBot.count(), 1);
    for (const nickname of ['abc', 'x'.repeat(30), '\u{1F3B5}'.repeat(30)]) assert.equal((await send('PUT', `/${id}`, { nickname })).status, 200, nickname);
    // ... but a name stored before that check, sent along unchanged by the dialog, does not block the other settings
    manager.getBot(id)!.updateConfig({ nickname: 'x'.repeat(41) });
    assert.equal((await send('PUT', `/${id}`, { nickname: 'x'.repeat(41), volume: 40 })).status, 200);

    // Replace
    const second = generateIdentity(8);
    assert.equal((await send('PUT', `/${id}/identity`, { identity: '1Vxyz' })).status, 400);
    assert.equal((await send('GET', `/${id}`)).body.uid, first.uid, 'a refused import changes nothing');
    const replaced = await send('PUT', `/${id}/identity`, { identity: valueOf(ts3Export(second)) });
    assert.equal(replaced.status, 200);
    assert.deepEqual(replaced.body, { uid: second.uid, securityLevel: securityLevelOf(second) });

    // Raise to a small target: same unique ID, higher level, saved
    const level = securityLevelOf(second);
    const target = level + 3;
    assert.equal((await send('POST', `/${id}/identity/raise`, { targetLevel: level })).status, 400, 'not above the current level');
    assert.equal((await send('POST', `/${id}/identity/raise`, { targetLevel: 37 })).status, 400, 'above the limit');
    const started = await send('POST', `/${id}/identity/raise`, { targetLevel: target });
    assert.equal(started.status, 202);
    let status = started.body;
    for (let i = 0; i < 600 && status.lastOutcome !== 'reached'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      status = (await send('GET', `/${id}/identity/raise`)).body;
    }
    assert.equal(status.lastOutcome, 'reached');
    assert.equal(status.runningBotId, null);
    assert.ok(status.level >= target);
    const afterRaise = await send('GET', `/${id}`);
    assert.equal(afterRaise.body.uid, second.uid, 'the unique ID stays');
    const raisedStored = JSON.parse(decrypt((await prisma.musicBot.findUnique({ where: { id } }))!.identityData!));
    assert.ok(securityLevelOf({ publicKeyString: raisedStored.publicKeyString, keyOffset: BigInt(raisedStored.keyOffset) }) >= target);

    // One at a time: a second bot waits, the running one cannot be replaced, cancel keeps what was reached
    const other = await send('POST', '/', { name: 'Other', serverConfigId: 1, identity: ts3Export(generateIdentity(8)) });
    const long = await send('POST', `/${id}/identity/raise`, { targetLevel: 36 });
    assert.equal(long.status, 202);
    assert.equal((await send('POST', `/${other.body.id}/identity/raise`, { targetLevel: 30 })).status, 409);
    assert.equal((await send('GET', `/${other.body.id}/identity/raise`)).body.runningBotId, id);
    assert.equal((await send('PUT', `/${id}/identity`, { identity: ts3Export(generateIdentity(8)) })).status, 409);
    const cancelled = await send('DELETE', `/${id}/identity/raise`);
    assert.equal(cancelled.body.lastOutcome, 'cancelled');
    assert.equal(cancelled.body.runningBotId, null);
    assert.ok(cancelled.body.level >= target);

    // No answer ever carried the identity or a piece of a private key
    const secrets = [first, second].flatMap((i) => [
      i.privateKeyBigInt.toString(),
      (i.privateKey.export({ format: 'jwk' }) as { d: string }).d,
      valueOf(ts3Export(i)).slice(0, 40),
    ]);
    for (const text of responses) {
      assert.ok(!/identityData/.test(text), 'identityData never leaves the backend');
      for (const secret of secrets) assert.ok(!text.includes(secret), 'no private key in an answer');
    }
  } finally {
    await manager.cancelIdentityRaise(1).catch(() => {});
    server?.close();
    await prisma.$disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
