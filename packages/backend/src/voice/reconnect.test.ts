// #675: one connection and one chain of retries per bot, however Start, Stop and the automatic retry overlap,
// and a nickname TeamSpeak refuses is named as the reason. The server here only listens and never answers.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Ts3Client } from './tslib/client.js';
import { generateIdentity } from './tslib/identity.js';

// voice-bot creates the music folders on import; /data/music is not writable on a CI runner (see connect-refusal.test.ts)
let tempMusicDir: string | null = null;
if (!process.env.MUSIC_DIR) {
  tempMusicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-reconnect-test-'));
  process.env.MUSIC_DIR = tempMusicDir;
}
const { VoiceBot } = await import('./voice-bot.js');
const { VoiceBotManager } = await import('./voice-bot-manager.js');

const identity = generateIdentity(0);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const outcome = (p: Promise<unknown>) => p.then(() => 'connected', (e: Error) => e.message);

let server: dgram.Socket;
let port = 0;
before(async () => {
  server = dgram.createSocket('udp4');
  await new Promise<void>((r) => server.bind(0, '127.0.0.1', r));
  port = server.address().port;
});
after(() => {
  server.close();
  if (tempMusicDir) fs.rmSync(tempMusicDir, { recursive: true, force: true });
});

// The resend timers (100 ms) that are running: the ones the bug left behind
const resendTimers = new Set<unknown>();
const real = { setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
beforeEach(() => {
  resendTimers.clear();
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    const timer = real.setInterval(fn, ms);
    if (ms === 100) resendTimers.add(timer);
    return timer;
  }) as typeof setInterval;
  globalThis.clearInterval = ((timer: any) => { resendTimers.delete(timer); real.clearInterval(timer); }) as typeof clearInterval;
});
afterEach(() => Object.assign(globalThis, real));

const opts = () => ({ host: '127.0.0.1', port, identity, nickname: 'test-bot' });

/** The server lets the client in, as far as the client can tell. */
const accept = (client: Ts3Client) => (client as any).handleInitServer({ aclid: '7' });

test('tslib: a second connect() ends the first instead of leaving its timer and socket behind', async () => {
  const client = new Ts3Client();
  const first = outcome(client.connect(opts()));
  await wait(50);
  const firstSocket = (client as any).socket;
  const second = outcome(client.connect(opts()));
  assert.equal(await first, 'Connection aborted');
  await wait(50);
  assert.equal(resendTimers.size, 1);
  assert.throws(() => firstSocket.address(), 'the first socket is closed');
  accept(client);
  assert.equal(await second, 'connected');
  client.forceClose();
  assert.equal(resendTimers.size, 0);
});

test('tslib: two connect() calls still looking up the host end up with one connection', async () => {
  const client = new Ts3Client();
  const [first, second] = [outcome(client.connect(opts())), outcome(client.connect(opts()))];
  assert.equal(await first, 'Connection aborted');
  await wait(50);
  assert.equal(resendTimers.size, 1);
  client.forceClose();
  assert.equal(await second, 'Connection aborted');
});

test('tslib: the teardown of disconnect() does not reach a connection opened after it', async () => {
  const client = new Ts3Client();
  let disconnects = 0;
  client.on('disconnected', () => disconnects++);
  const first = outcome(client.connect(opts()));
  await wait(50);
  client.disconnect();
  const second = outcome(client.connect(opts()));
  assert.equal(await first, 'Connection aborted');
  await wait(700); // past the 500 ms after which the old teardown used to close whatever was open
  assert.equal(client.getState(), 'init');
  assert.equal(disconnects, 0);
  accept(client);
  assert.equal(await second, 'connected');
  client.forceClose();
});

test('tslib: a socket error while connecting ends the attempt with its timer', async () => {
  const client = new Ts3Client();
  client.on('error', () => undefined);
  let disconnects = 0;
  client.on('disconnected', () => disconnects++);
  const attempt = outcome(client.connect(opts()));
  await wait(50);
  (client as any).socket.emit('error', new Error('recvmsg EIO'));
  assert.equal(await attempt, 'recvmsg EIO');
  await wait(600);
  assert.equal(disconnects, 1);
  assert.equal(resendTimers.size, 0);
});

test('tslib: a failed host lookup of an overtaken attempt leaves the new one alone', async (t) => {
  t.mock.method(dns.promises, 'lookup', async (host: string) => {
    if (host === '127.0.0.1') return { address: host, family: 4 };
    await wait(50);
    throw new Error('getaddrinfo ENOTFOUND');
  });
  const client = new Ts3Client();
  const first = outcome(client.connect({ ...opts(), host: 'ts.example' }));
  const second = outcome(client.connect(opts()));
  assert.equal(await first, 'Connection aborted');
  assert.equal(client.getState(), 'init');
  accept(client);
  assert.equal(await second, 'connected');
  client.forceClose();
});

test('tslib: a voice port that does not exist fails the attempt, not the process', async () => {
  const client = new Ts3Client();
  assert.equal(await outcome(client.connect({ ...opts(), port: 99870 })), 'Invalid voice port 99870');
  assert.equal(client.getState(), 'disconnected');
});

test('tslib: a repeated initserver changes nothing', async () => {
  const client = new Ts3Client();
  const attempt = outcome(client.connect(opts()));
  await wait(50);
  accept(client);
  await attempt;
  const ping = (client as any).pingTimer;
  accept(client);
  assert.equal((client as any).pingTimer, ping);
  client.forceClose();
});

test('tslib: let in while being stopped, the client leaves again instead of staying behind on the server', async () => {
  const client = new Ts3Client();
  const attempt = outcome(client.connect(opts()));
  await wait(50);
  client.disconnect();
  const sent: string[] = [];
  client.sendCommand = (cmd: string) => { sent.push(cmd); };
  accept(client);
  assert.deepEqual(sent.map((c) => c.split(' ')[0]), ['clientdisconnect']);
  assert.equal(await attempt, 'Connection aborted');
  assert.equal(client.getState(), 'disconnected');
});

test('tslib: an unknown error answer to the handshake is named once the attempt times out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new Ts3Client();
  const attempt = outcome(client.connect(opts()));
  await new Promise<void>((r) => server.once('message', () => r()));
  (client as any).handleCommandData(Buffer.from('error id=770 msg=some\\snew\\srefusal'), 0);
  t.mock.timers.tick(15000);
  assert.equal(await attempt, 'Connection timeout (the server answered: TS3 error 770: some new refusal)');
  client.forceClose();
});

function newBot() {
  const bot = new VoiceBot({ id: 1, serverConfigId: 1, name: 't', serverHost: '127.0.0.1', serverPort: port, nickname: 'test-bot', volume: 50, identity });
  bot.on('error', () => undefined);
  return { bot, client: (bot as any).client as Ts3Client };
}

test('bot: Start while an attempt is connecting is refused with the reason', async () => {
  const { bot, client } = newBot();
  const first = outcome(bot.start());
  assert.match(await outcome(bot.start()), /already connecting/);
  await wait(50);
  accept(client);
  assert.equal(await first, 'connected');
  bot.ensureDisconnected();
});

test('bot: Start right after Stop waits for the teardown, then connects', async () => {
  const { bot, client } = newBot();
  const first = outcome(bot.start());
  await wait(50);
  accept(client);
  await first;
  await bot.stop();
  const second = outcome(bot.start());
  await wait(100);
  assert.equal(client.getState(), 'disconnecting', 'still ending the old connection');
  await wait(500);
  accept(client);
  assert.equal(await second, 'connected');
  await wait(600);
  assert.equal(bot.status, 'connected');
  bot.ensureDisconnected();
});

test('bot: Stop, Start, Stop in a row leaves it stopped', async () => {
  const { bot } = newBot();
  const first = outcome(bot.start());
  await wait(50);
  await bot.stop();
  const second = outcome(bot.start());
  await bot.stop();
  assert.match(await first, /stopped before it was connected/);
  assert.match(await second, /stopped before it was connected/);
  assert.equal(bot.status, 'stopped');
  assert.equal(resendTimers.size, 0);
});

test('bot: Skip and Previous do not make a bot without a connection look connected', () => {
  const { bot } = newBot();
  assert.throws(() => bot.skip(), /not connected/i);
  assert.throws(() => bot.previous(), /not connected/i);
  assert.equal(bot.status, 'stopped');
});

test('bot: a nickname TeamSpeak refuses is final and says so', async () => {
  const { bot, client } = newBot();
  const attempt = outcome(bot.start());
  await wait(50);
  (client as any).handleCommandData(Buffer.from('error id=1541 msg=invalid\\sparameter\\ssize'), 0);
  assert.equal(await attempt, 'TS3 error 1541: invalid parameter size');
  assert.equal(bot.failureKind, 'nickname');
  assert.equal(bot.hasFatalError, true);
  bot.ensureDisconnected();
});

/** A manager with one bot whose start() is replaced; `starts` counts the calls. */
function managed() {
  const manager: any = new VoiceBotManager({} as any, { clients: new Set() } as any, { tryGetClient: () => null } as any);
  manager.runAutoplayOnConnect = async () => undefined;
  const bot: any = manager.createBotInstance({ id: 1, serverConfigId: 1, name: 't', serverHost: '127.0.0.1', serverPort: port, nickname: 'test-bot', volume: 50, identity });
  manager.bots.set(1, bot);
  const run = { starts: 0, fail: true };
  bot.start = async () => {
    run.starts++;
    if (run.fail) throw new Error('Connection timeout');
    bot._status = 'connected';
    bot.emit('connected');
  };
  return { manager, bot, run };
}
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

test('manager: a disconnect during a running attempt starts no second chain', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { manager, bot, run } = managed();
  bot.emit('disconnected');
  t.mock.timers.tick(1000); // the attempt begins, with its 5 s pause
  bot.emit('disconnected');
  assert.equal(manager.reconnectState.get(1).timer, null, 'nothing planned beside the running attempt');
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(run.starts, 1);
  bot.emit('disconnected'); // the teardown of the failed attempt
  assert.equal(manager.reconnectState.get(1).attempts, 2);
  t.mock.timers.tick(2000);
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(run.starts, 2);
});

test('manager: a bot stopped during an attempt does not come back by itself', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { manager, bot, run } = managed();
  bot.emit('disconnected');
  t.mock.timers.tick(1000);
  await manager.stopBot(1);
  t.mock.timers.tick(60000);
  await settle();
  assert.equal(run.starts, 0);
  assert.equal(manager.reconnectState.size, 0);
});

test('manager: a bot removed while its Start waits for the old connection stays off the server', async () => {
  const { bot, client } = newBot();
  const manager: any = new VoiceBotManager({ musicBot: { delete: async () => undefined } } as any, null as any, { tryGetClient: () => null } as any);
  manager.bots.set(1, bot);
  await manager.stopBot(1);
  const start = outcome(manager.startBot(1));
  await manager.removeBot(1);
  assert.match(await start, /stopped before it was connected/);
  assert.equal(client.getState(), 'disconnected');
});

test('manager: stopAll waits until the goodbye is out, the process ends right after it', async () => {
  const { bot, client } = newBot();
  const attempt = outcome(bot.start());
  await wait(50);
  accept(client);
  await attempt;
  const manager: any = new VoiceBotManager({} as any, null as any, { tryGetClient: () => null } as any);
  manager.bots.set(1, bot);
  await manager.stopAll();
  assert.equal(client.getState(), 'disconnected');
});

test('manager: a manual Start ends the chain, one that is refused leaves it alone', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { manager, bot, run } = managed();
  bot.emit('disconnected');
  bot._status = 'starting';
  await assert.rejects(manager.startBot(1), /already connecting/);
  assert.equal(manager.reconnectState.get(1).attempts, 1);
  bot._status = 'stopped';
  run.fail = false;
  await manager.startBot(1);
  t.mock.timers.tick(60000);
  await settle();
  assert.equal(run.starts, 1);
  assert.equal(manager.reconnectState.size, 0);
});

test('manager: after ten failed retries it gives up for good', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { manager, bot, run } = managed();
  bot.emit('disconnected');
  for (let i = 0; i < 15; i++) {
    t.mock.timers.tick(30000);
    t.mock.timers.tick(5000);
    await settle();
    bot.emit('disconnected');
  }
  assert.equal(run.starts, 10);
  assert.equal(manager.getConnectionInfo(1).phase, 'failed');
});
