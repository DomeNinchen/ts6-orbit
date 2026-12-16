// #543: a refused command of a connected bot must not end its connection, and
// a refused connect must name the right reason (codes measured on TS6 beta15).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Ts3Client } from './tslib/client.js';

// Importing voice-bot creates the music folders at MUSIC_DIR (voice/audio/media-dirs.ts), /data/music by
// default - not writable on a CI runner; a temp dir instead, imported dynamically so this line runs first.
let tempMusicDir: string | null = null;
if (!process.env.MUSIC_DIR) {
  tempMusicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-connect-refusal-test-'));
  process.env.MUSIC_DIR = tempMusicDir;
}
after(() => { if (tempMusicDir) fs.rmSync(tempMusicDir, { recursive: true, force: true }); });
const { VoiceBot, classifyConnectRefusal } = await import('./voice-bot.js');
type VoiceBot = InstanceType<typeof VoiceBot>;

test('connect refusals: kind and whether retrying is pointless', () => {
  assert.deepEqual(classifyConnectRefusal(1028), { kind: 'password', fatal: true });
  assert.deepEqual(classifyConnectRefusal(1027), { kind: 'serverFull', fatal: true });
  assert.deepEqual(classifyConnectRefusal(2568), { kind: 'permission', fatal: true });
  assert.deepEqual(classifyConnectRefusal(3329, 'You are banned permanently.'), { kind: 'banned', fatal: true });
  assert.deepEqual(classifyConnectRefusal(3329, 'flood prevention, please try again later'), { kind: 'flood', fatal: false });
  // #552, measured on TS6 beta15: identity level below the server's (extra_msg = level needed), unique ID already connected
  assert.deepEqual(classifyConnectRefusal(519, '19'), { kind: 'securityLevel', fatal: true });
  assert.deepEqual(classifyConnectRefusal(521), { kind: 'clones', fatal: true });
  assert.equal(classifyConnectRefusal(1796), null);
  assert.equal(classifyConnectRefusal(768), null);
});

/** Feeds one server command line into a Ts3Client in the given state; reports whether it gave up the connection. */
function feed(state: string, line: string): { disconnected: boolean; errors: string[] } {
  const client = new Ts3Client();
  const out = { disconnected: false, errors: [] as string[] };
  (client as any).state = state;
  client.disconnect = () => { out.disconnected = true; };
  client.on('error', (e: Error) => out.errors.push(e.message));
  (client as any).handleCommandData(Buffer.from(line), 0);
  return out;
}

test('tslib: 2568 while connected ends only the command', () => {
  const r = feed('connected', 'error id=2568 msg=insufficient\\sclient\\spermissions return_code=pm failed_permid=222');
  assert.equal(r.disconnected, false);
  assert.deepEqual(r.errors, []);
});

test('tslib: refused clientinit disconnects and names the missing permission', () => {
  const r = feed('handshake', 'error id=2568 msg=insufficient\\sclient\\spermissions failed_permid=143');
  assert.equal(r.disconnected, true);
  assert.deepEqual(r.errors, ['TS3 error 2568: insufficient client permissions (missing permission id 143)']);
  for (const id of [1027, 1028, 3329]) assert.equal(feed('handshake', `error id=${id} msg=x`).disconnected, true, String(id));
  assert.equal(feed('handshake', 'error id=768 msg=x').disconnected, false);
});

function bot(): { bot: VoiceBot; client: Ts3Client; fatal: string[] } {
  const b = new VoiceBot({ id: 1, serverConfigId: 1, name: 't', serverHost: '127.0.0.1', serverPort: 9987, nickname: 'test-bot', volume: 50 });
  const fatal: string[] = [];
  b.on('fatalError', (m: string) => fatal.push(m));
  b.on('error', () => undefined);
  return { bot: b, client: (b as any).client, fatal };
}

test('bot: a refused reply while connected is recorded, the bot stays up', async () => {
  const { bot: b, client, fatal } = bot();
  client.getState = () => 'connected';
  client.emit('ts3error', { id: '2568', msg: 'insufficient client permissions', return_code: 'pm', failed_permid: '222' });
  assert.equal(b.hasFatalError, false);
  assert.equal(b.failureKind, null);
  assert.deepEqual(fatal, []);
  assert.equal(b.deniedAction?.action, 'privateMessage');
  assert.equal(b.deniedAction?.permission, 'id 222'); // no WebQuery here, so no name
  client.emit('ts3error', { id: '2568', msg: 'x', return_code: 'defaultchannel', failed_permid: '143' });
  assert.equal(b.deniedAction?.action, 'joinChannel');
  client.emit('ts3error', { id: '0', msg: 'ok', return_code: 'pm' });
  assert.equal(b.deniedAction?.action, 'joinChannel', 'a success answer leaves the hint');
  assert.equal(b.status, 'stopped');
});

test('bot: a wrong server password while connecting is final and says so', () => {
  const { bot: b, client, fatal } = bot();
  client.getState = () => 'handshake';
  client.emit('ts3error', { id: '1028', msg: 'invalid server password' });
  assert.equal(b.failureKind, 'password');
  assert.equal(b.hasFatalError, true);
  assert.equal(fatal.length, 1);
});

test('bot: flood protection while connecting is retried, not final', () => {
  const { bot: b, client, fatal } = bot();
  client.getState = () => 'handshake';
  client.emit('ts3error', { id: '3329', msg: 'you are banned', extra_msg: 'flood prevention, please try again later' });
  assert.equal(b.failureKind, 'flood');
  assert.equal(b.hasFatalError, false);
  assert.equal(b.isFloodBlocked, true);
  assert.deepEqual(fatal, []);
});
