// #675: one connection and one chain of retries per bot, however Start, Stop and the automatic retry overlap,
// and a nickname TeamSpeak refuses is named as the reason. The server here only listens and never answers.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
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
const { MusicCommandHandler } = await import('./music-command-handler.js');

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

/** A connected bot that plays silence; `decoded` has file and start second of every decoder. */
async function playingBot() {
  const { bot, client } = newBot();
  client.sendVoice = () => undefined;
  const decoded: [string, number][] = [];
  (bot as any).pipeline.fileToPcmStream = (file: string, startSec: number) => {
    decoded.push([file, startSec]);
    return { stdout: Readable.from([Buffer.alloc(48000 * 4 * 5)]), process: new EventEmitter(), kill: () => undefined };
  };
  const connect = async () => {
    const started = bot.start();
    while (client.getState() !== 'init') await wait(10); // after a Stop the old connection ends first
    accept(client);
    await started;
  };
  const song = (file: string) => { const item = { id: file, title: file, filePath: file, duration: 5, source: 'local' as const }; bot.queue.add(item); return item; };
  await connect();
  song('one');
  song('two');
  await bot.play(bot.queue.next()!);
  await wait(200);
  /** The connection ends; `timeout` = seconds without a word from the server before. */
  const lost = (timeout = 0) => {
    Object.assign(client, { lastMessageTime: Date.now() - timeout * 1000 });
    if (timeout) client.emit('error', new Error('Connection timeout - no response'));
    (client as any).cleanup();
  };
  return { bot, client, decoded, connect, lost };
}

type Playing = Awaited<ReturnType<typeof playingBot>>;

test('bot: what a lost connection cut off goes on, a song where it was last heard', async () => {
  // What happens to the bot, and what it plays after the reconnect
  const cases: Record<string, [(b: Playing) => unknown, string, 'where it was' | 'from the start']> = {
    kick: [({ lost }) => { lost(); lost(); }, 'one', 'where it was'], // the second one: an attempt that failed in between
    timeout: [({ lost }) => lost(30), 'one', 'from the start'], // nobody heard the last 30 s
    'timeout while the song is starting': [({ bot, lost }) => { void bot.play(bot.queue.current!); lost(30); }, 'one', 'from the start'],
    'alone in the channel': [({ bot, lost }) => { (bot as any)._idlePaused = true; bot.pause(); lost(); }, 'one', 'where it was'],
    'taken out of the queue while it plays': [({ bot, lost }) => { bot.queue.removeAt(0); lost(); }, 'one', 'where it was'],
    'taken out while the bot is away': [({ bot, lost }) => { lost(); bot.queue.removeAt(0); }, 'two', 'from the start'],
    'another one chosen while the bot is away': [({ bot, lost }) => { lost(); bot.queue.playNow(1); }, 'two', 'from the start'],
  };
  for (const [name, [happens, song, where]] of Object.entries(cases)) {
    const rig = await playingBot();
    await happens(rig);
    await rig.connect();
    assert.equal(await rig.bot.continueCutOff(), true, name);
    const [file, at] = rig.decoded.at(-1)!;
    assert.deepEqual([rig.bot.status, file], ['playing', song], name);
    assert.ok(where === 'where it was' ? at >= 0.1 && at < 1 : at === 0, `${name}: ${at} s`);
    rig.bot.ensureDisconnected();
  }
});

test('bot: nothing goes on after a Stop, another song or a cleared queue', async () => {
  const cases: Record<string, (b: Playing) => unknown> = {
    stop: async ({ bot, lost, connect }) => { lost(); await bot.stop(); await connect(); },
    other: async ({ bot, lost, connect }) => { lost(); await connect(); await bot.play(bot.queue.next()!); },
    cleared: ({ bot, lost, connect }) => { lost(); bot.queue.clear(); return connect(); },
  };
  for (const [name, happens] of Object.entries(cases)) {
    const rig = await playingBot();
    await happens(rig);
    assert.equal(await rig.bot.continueCutOff(), false, name);
    rig.bot.ensureDisconnected();
  }
});

test('bot: a pause outlasts a lost connection, a Stop ends it', async () => {
  const station = { id: 'radio_1', title: 'r', filePath: '', source: 'radio' as const, streamUrl: 'https://example.com/r' };
  for (const [name, isStation, timeout] of [['song', false, 0], ['song, timeout', false, 30], ['station', true, 0], ['station, timeout', true, 30]] as const) {
    const { bot, connect, lost, decoded } = await playingBot();
    if (isStation) { Object.assign(bot, { _nowPlaying: station, _isStreaming: true }); bot.queue.clear(); }
    bot.playStream = async () => { decoded.push(['station', 0]); };
    bot.pause();
    const before = decoded.length;
    lost(timeout); lost(); // the second one: an attempt that failed in between
    await connect();
    assert.equal(await bot.continueCutOff(), true, `${name}: no autoplay`);
    assert.deepEqual([bot.status, decoded.length], ['connected', before], `${name}: silent`);
    await bot.stop();
    await connect();
    assert.equal(await bot.continueCutOff(), false, `${name}: autoplay after Stop and Start`);
    bot.ensureDisconnected();
  }
});

test('bot: a live broadcast cut off goes on as a retry, so that the queue follows when it is over', async () => {
  const { bot, connect, lost } = await playingBot();
  const live = { id: 'l', title: 'l', filePath: '', source: 'live' as const, streamUrl: 'https://example.com/l' };
  (bot as any)._nowPlaying = live;
  lost();
  await connect();
  const streams: unknown[] = [];
  bot.playStream = async (item, opts) => { streams.push([item, opts]); };
  assert.equal(await bot.continueCutOff(), true);
  assert.deepEqual(streams, [[live, { continuing: true, liveRetry: 1 }]]);
  bot.ensureDisconnected();
});

/** `playingBot` with "one" (playing), "two" and "three" in the queue; the files in `gone` cannot be decoded. */
async function botWithGoneFiles(...gone: string[]) {
  const rig = await playingBot();
  const { bot } = rig;
  bot.queue.add({ id: 'three', title: 'three', filePath: 'three', duration: 5, source: 'local' });
  bot.on('error', () => undefined); // the manager logs it
  const decode = (bot as any).pipeline.fileToPcmStream;
  (bot as any).pipeline.fileToPcmStream = (file: string, startSec: number) => {
    if (!gone.includes(file)) return decode(file, startSec);
    const ffmpeg = new EventEmitter();
    setImmediate(() => ffmpeg.emit('close', 1));
    return { stdout: Readable.from([]), process: ffmpeg, kill: () => undefined };
  };
  return { ...rig, gone };
}

const liveSwitchedOff = (bot: object) => { (bot as any).config.getLiveSettings = async () => ({ liveAudioEnabled: false, liveMaxMinutes: 0 }); };

test('bot: whatever started a title that cannot be played, the queue goes on with the next one', async () => {
  const cases: Record<string, (b: Awaited<ReturnType<typeof botWithGoneFiles>>) => unknown> = {
    'its turn has come': ({ bot }) => bot.skip(),
    'chosen by somebody or a flow, who gets the reason': ({ bot }) => assert.rejects(bot.playItem(bot.queue.next()!), /no longer exists/),
    'resumed after its file was deleted': ({ bot, gone }) => { bot.pause(); gone.push('one'); bot.resume(); },
    'another place in it, after its file was deleted': ({ bot, gone }) => { gone.push('one'); bot.seek(2); },
    'a station that breaks off, chosen over the queue': async ({ bot }) => {
      const ffmpeg = new EventEmitter();
      (bot as any).pipeline.toPcmStream = async () => ({ stdout: Readable.from([]), process: ffmpeg, kill: () => undefined });
      await bot.playStream({ id: 'radio_1', title: 'Station', filePath: '', source: 'radio', streamUrl: 'http://127.0.0.1:1/' });
      ffmpeg.emit('close', 1);
    },
    'a paused live stream, switched off in the settings by now': ({ bot }) => {
      liveSwitchedOff(bot);
      const live = { id: 'l', title: 'l', filePath: '', source: 'live' as const, streamUrl: 'https://example.com/l' };
      Object.assign(bot, { _status: 'paused', _nowPlaying: live, _pausedStream: live });
      bot.resume();
    },
    'taken out of the queue in the meantime': async ({ bot }) => { bot.skip(); await wait(100); bot.queue.removeAt(0); },
    'the connection is lost in the meantime': async ({ bot, lost, connect }) => { bot.skip(); await wait(100); lost(); await connect(); await outcome(bot.continueCutOff()); },
  };
  const plays = await Promise.all(Object.entries(cases).map(async ([name, happens]) => {
    const rig = await botWithGoneFiles('two');
    await happens(rig);
    for (let i = 0; i < 40 && rig.decoded.at(-1)![0] !== 'three'; i++) await wait(100);
    const [title] = rig.decoded.at(-1)!;
    rig.bot.ensureDisconnected();
    return [name, title];
  }));
  assert.deepEqual(plays, Object.keys(cases).map((name) => [name, 'three']));
});

test('bot: a Stop ends the wait for the next title, and a queue of nothing but such titles comes to rest', async () => {
  const [stopped, allGone] = await Promise.all([botWithGoneFiles('two'), botWithGoneFiles('two', 'three')]);
  const sent: string[] = [];
  allGone.client.sendCommand = (cmd: any) => { sent.push(String(cmd)); };
  for (const { bot } of [stopped, allGone]) bot.skip();
  await wait(100);
  (new MusicCommandHandler({} as any, null as any) as any).handleStop(stopped.bot, 5); // chat !stop, while nothing plays
  await wait(2300);
  assert.deepEqual([stopped.bot.status, stopped.decoded.at(-1)![0], stopped.bot.queue.length], ['connected', 'one', 2]);
  assert.deepEqual([allGone.bot.status, allGone.decoded.at(-1)![0], allGone.bot.queue.length], ['connected', 'one', 0]);
  // Not a nickname change per title: TeamSpeak takes that for a flood
  assert.deepEqual(sent.filter((c) => c.includes('client_nickname')), ['clientupdate client_nickname=test-bot']);
  for (const { bot } of [stopped, allGone]) bot.ensureDisconnected();
});

test('bot: a title that cannot be played leaves alone what plays or is paused', async () => {
  const { bot, decoded, lost, connect } = await botWithGoneFiles();
  liveSwitchedOff(bot);
  await assert.rejects(bot.playItem({ id: 'l', title: 'l', filePath: '', source: 'live', streamUrl: 'https://example.com/l' }), /switched off/);
  assert.equal(bot.status, 'playing');
  bot.pause();
  lost();
  await connect();
  assert.equal(await bot.continueCutOff(), true, "a person's pause outlasts the connection");
  await wait(1200);
  assert.deepEqual([bot.status, decoded.length], ['connected', 1]);
  bot.ensureDisconnected();
});

test('bot: the nickname and the vote skip hint name a title once it plays, also one that was paused before that', async () => {
  const { bot, client } = await botWithGoneFiles('three');
  const names: string[] = [], started: string[] = [];
  client.sendCommand = (cmd: any) => { const name = /client_nickname=(\S+)/.exec(String(cmd)); if (name) names.push(name[1].split('\\s').at(-1)!); };
  bot.on('started', (item) => started.push(item.title));
  let measured = () => {};
  Object.assign((bot as any).config, { normalizeLoudness: true, getLoudnessFilter: () => new Promise((resolve) => { measured = () => resolve(null); }) });
  bot.skip(); // "two", which is measured first
  await wait(50);
  bot.pause();
  measured();
  await wait(50);
  assert.deepEqual([names, started], [[], []]);
  bot.resume();
  await wait(100);
  bot.seek(2);
  await wait(100);
  bot.skip(); // "three", which is gone
  await wait(50);
  measured();
  await wait(100);
  assert.deepEqual([names, started], [['two'], ['two']]);
  bot.ensureDisconnected();
});

test('manager: autoplay starts again after Stop, but not over a pause, a queue, a rejoin or something just started', async () => {
  const db = {
    musicBot: { findUnique: async () => ({ id: 1, serverConfigId: 1, autoplayMode: 'song', autoplaySongId: 7 }) },
    song: { findFirst: async () => ({ id: 7, title: 'Auto', filePath: 'auto', source: 'local' }) },
    musicBlockEntry: { findMany: async () => [] },
  };
  const manager: any = new VoiceBotManager(db as any, null as any, { tryGetClient: () => null } as any);
  const { bot } = newBot();
  manager.bots.set(1, bot);
  let played = 0;
  bot.play = async () => { played++; };
  const connected = async (status = 'connected') => { Object.assign(bot, { _status: status }); await manager.runAutoplayOnConnect(1, bot); return played; };
  assert.equal(await connected(), 1);
  assert.equal(await connected(), 1, 'cut off while it was paused');
  await manager.stopBot(1, { rejoin: true });
  assert.equal(await connected(), 1, 'a flow lets the bot join another channel');
  await manager.stopBot(1);
  assert.equal(await connected(), 2, 'Stop and Start');
  await manager.stopBot(1);
  assert.equal(await connected('playing'), 2, 'somebody was faster');
  bot.queue.add({ id: 'x', title: 'x', filePath: 'x', source: 'local' });
  assert.equal(await connected(), 2, 'a request is waiting');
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

// #705: keepReconnecting
/** `rounds` times: the pause runs out, the attempt fails, its connection is torn down. */
async function failFor(t: any, bot: any, rounds: number, ms: number) {
  for (let i = 0; i < rounds; i++) {
    t.mock.timers.tick(ms);
    t.mock.timers.tick(5000);
    await settle();
    bot.emit('disconnected');
  }
}

test('manager: with keepReconnecting it goes on every five minutes after the ten retries', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { manager, bot, run } = managed();
  manager.setKeepReconnecting(1, true);
  bot.emit('disconnected');
  await failFor(t, bot, 10, 30000);
  assert.equal(run.starts, 10);
  await failFor(t, bot, 1, 290000);
  assert.equal(run.starts, 10, 'no attempt before the five minutes are over');
  await failFor(t, bot, 5, 300000);
  assert.equal(run.starts, 15);
  const info = manager.getConnectionInfo(1);
  assert.deepEqual([info.phase, info.endless], ['retrying', true]);
  run.fail = false;
  t.mock.timers.tick(300000);
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(manager.getConnectionInfo(1), null);
  assert.equal(manager.reconnectState.size, 0);
});

test('manager: switching keepReconnecting revives a bot that gave up, and ends the endless attempts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { manager, bot, run } = managed();
  bot.emit('disconnected');
  await failFor(t, bot, 11, 30000);
  assert.equal(manager.getConnectionInfo(1).phase, 'failed');
  manager.setKeepReconnecting(1, true);
  assert.equal(manager.getConnectionInfo(1).phase, 'retrying');
  await failFor(t, bot, 11, 300000);
  assert.equal(run.starts, 21);
  manager.setKeepReconnecting(1, false);
  assert.equal(manager.getConnectionInfo(1).phase, 'failed');
  await failFor(t, bot, 3, 300000);
  assert.equal(run.starts, 21);
});

test('manager: a full server or a connected identity is only waited for with keepReconnecting, a wrong password never', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [code, keep, retries] of [[1027, true, true], [521, true, true], [1027, false, false], [521, false, false],
    [1028, true, false], [3329, true, false], [1541, true, false], [2568, true, false], [519, true, false]] as const) {
    const { manager, bot, run } = managed();
    manager.setKeepReconnecting(1, keep);
    bot.start = async () => {
      run.starts++;
      bot._fatalError = false;
      bot.client.emit('ts3error', { id: String(code), msg: 'refused' });
      throw new Error('refused');
    };
    await outcome(manager.startBot(1));
    bot.client.emit('disconnected');
    await failFor(t, bot.client, 12, 300000);
    assert.equal(run.starts, retries ? 13 : 1, `code ${code}, keepReconnecting ${keep}`);
    assert.equal(manager.getConnectionInfo(1).phase, retries ? 'retrying' : 'failed');
    manager.setKeepReconnecting(1, false);
    assert.equal(manager.getConnectionInfo(1).phase, 'failed');
    assert.equal(manager.reconnectState.size, 0);
  }
});

test('manager: with keepReconnecting a flood refusal is waited for beyond the ten retries too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { manager, bot, run } = managed();
  manager.setKeepReconnecting(1, true);
  bot.start = async () => {
    run.starts++;
    bot.client.emit('ts3error', { id: '3329', msg: 'you are banned', extra_msg: 'flood prevention, please try again later' });
    throw new Error('Connection timeout');
  };
  bot.emit('disconnected');
  await failFor(t, bot, 14, 300000);
  assert.equal(run.starts, 14);
  assert.deepEqual([manager.getConnectionInfo(1).phase, manager.getConnectionInfo(1).kind], ['retrying', 'flood']);
});
