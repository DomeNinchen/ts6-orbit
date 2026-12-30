// How many video streams may run at once, and that a refused, ended or lost one leaves the others alone.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

// Set before voice-bot is imported, which reads MUSIC_DIR once
const musicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-video-slot-test-'));
process.env.MUSIC_DIR = musicDir;
for (const name of ['a.mp4', 'b.mp4']) fs.writeFileSync(path.join(musicDir, name), '');

/** What the shared sidecar was told, in order and for which stream: "1 /source a.mp4", "1 /stream/close". */
let calls: string[] = [];
/** What it is: one that runs several streams, started at 1000. */
let version: { version: string; multiStream?: boolean };
let open: Set<string>;
let startedAt: number | undefined;
let peers: { status: number; body: string };
/** The sidecar takes calls but does not answer them. */
let hangs = false;
const sidecar = http.createServer((req, res) => {
  let text = '';
  req.on('data', (c) => { text += c; });
  req.on('end', () => {
    const body = text ? JSON.parse(text) : {};
    if (req.url === '/source') calls.push(`${body.stream} /source ${path.basename(body.source)}`);
    if (req.url === '/source/stop' || req.url === '/stream/close') calls.push(`${body.stream} ${req.url}`);
    if (req.url === '/stream/open') open.add(body.stream);
    if (req.url === '/stream/close') open.delete(body.stream);
    if (req.url === '/source' && version.multiStream && !open.has(body.stream)) { res.statusCode = 500; return res.end('not open'); }
    if (hangs) return;
    if (req.url === '/peer/close') calls.push(`${body.stream} /peer/close ${body.id}`);
    if (req.url === '/peer/create') { res.statusCode = peers.status; return res.end(peers.body); }
    res.end(JSON.stringify(req.url === '/version' ? version : req.url === '/health' ? { status: 'ok', startedAt } : {}));
  });
});
await new Promise<void>((resolve) => sidecar.listen(0, '127.0.0.1', resolve));
process.env.SIDECAR_URL = `http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`;
after(() => { sidecar.closeAllConnections(); sidecar.close(); fs.rmSync(musicDir, { recursive: true, force: true }); });

const { VoiceBot, VideoStreamLimitError } = await import('./voice-bot.js');
const { SidecarClient } = await import('./streaming/sidecar-client.js');
const { SidecarProcess, sharedSidecarProcess, stopSharedSidecarProcess } = await import('./streaming/sidecar-process.js');
type VoiceBot = InstanceType<typeof VoiceBot>;

/** A connected bot whose TeamSpeak server confirms every stream. */
function bot(id: number, over: object = {}): VoiceBot {
  const b = new VoiceBot({ id, serverConfigId: 1, name: `Name ${id}`, serverHost: '127.0.0.1', serverPort: 9987, nickname: `Nick ${id}`, volume: 50, ...over });
  const client = (b as any).client;
  let n = 0;
  client.getClientId = () => id;
  client.sendCommand = (cmd: string) => {
    if (cmd.startsWith('setupstream')) setTimeout(() => client.emit('command', { name: 'notifystreamstarted', params: { id: `stream-${id}-${++n}`, clid: String(id) } }), 5);
  };
  (b as any)._status = 'connected';
  return b;
}
const code = (want: string) => (err: any) => { assert.equal(err.code, want, err.message); return true; };

const limits = (total: number, perServer = 0) => ({ getVideoStreamLimits: async () => ({ total, perServer }) });
const ended = (b: VoiceBot) => new Promise((resolve) => b.once('videoStreamStopped', resolve));

beforeEach(() => { calls = []; version = { version: '4.1.0', multiStream: true }; open = new Set(); startedAt = 1000; peers = { status: 200, body: '{"sdp":"v=0"}' }; });

test('of two simultaneous starts one streams, the other is refused by name, and a stop frees the sidecar', async () => {
  const [a, b] = [bot(1), bot(2)];
  const [first, second] = await Promise.allSettled([a.startVideoStream('a.mp4'), b.startVideoStream('b.mp4')]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  const err = (second as PromiseRejectedResult).reason;
  assert.ok(err instanceof VideoStreamLimitError);
  assert.deepEqual([err.statusCode, err.code, err.details, err.limit], [409, 'VIDEO_STREAM_LIMIT', 'Name 1', { max: 1, hidden: 0 }]);
  assert.equal(err.message, 'Only 1 video stream can run at a time in this manager, already streaming: "Nick 1"');
  // The refused bot has nothing to stop and must not reach the sidecar
  await b.stopVideoStream();
  await assert.rejects(b.startVideoStream('b.mp4'), code('VIDEO_STREAM_LIMIT'));
  await assert.rejects(a.startVideoStream('b.mp4'), code('VIDEO_STREAM_ACTIVE'));
  assert.deepEqual(calls, ['1 /source a.mp4']);
  assert.equal(a.videoStreaming, true);

  await a.stopVideoStream();
  await b.startVideoStream('b.mp4');
  assert.deepEqual(calls, ['1 /source a.mp4', '1 /source/stop', '1 /stream/close', '2 /source b.mp4']);
  await b.stopVideoStream();
});

test('a bot on another virtual server is not named unless the caller decides so', async () => {
  const a = bot(1);
  await a.startVideoStream('a.mp4');
  for (const other of [bot(2, { serverConfigId: 2 }), bot(3, { serverPort: 9988 })]) {
    const err: any = await other.startVideoStream('b.mp4').then(() => assert.fail('was not refused'), (e) => e);
    assert.deepEqual([err.code, err.details, err.limit], ['VIDEO_STREAM_LIMIT', undefined, { max: 1, hidden: 1 }]);
    assert.match(err.message, /already streaming: a music bot on another virtual server$/);
    assert.deepEqual(err.bots.map((b: any) => b.id), [1]);
    assert.equal(err.naming(() => true).details, 'Name 1');
  }
  await a.stopVideoStream();
});

test('streams run side by side up to the limit; what one bot does stays with its own stream', async () => {
  const [a, b, c] = [1, 2, 3].map((id) => bot(id, limits(2)));
  const starts = await Promise.allSettled([a.startVideoStream('a.mp4'), b.startVideoStream('b.mp4'), c.startVideoStream('a.mp4')]);
  assert.deepEqual(starts.map((s) => s.status), ['fulfilled', 'fulfilled', 'rejected']);
  const err = (starts[2] as PromiseRejectedResult).reason;
  assert.deepEqual([err.code, err.details, err.limit], ['VIDEO_STREAM_LIMIT', 'Name 1, Name 2', { max: 2, hidden: 0 }]);
  assert.deepEqual([...calls].sort(), ['1 /source a.mp4', '2 /source b.mp4']);

  calls = [];
  await a.setVideoSource('b.mp4');
  await a.stopVideoStream();
  assert.deepEqual(calls, ['1 /source b.mp4', '1 /source/stop', '1 /stream/close']);
  assert.equal(b.videoStreaming, true);
  await c.startVideoStream('a.mp4');
  await Promise.all([b.stopVideoStream(), c.stopVideoStream()]);
});

test('a server connection can have a limit of its own below the one of the manager', async () => {
  const [a, b] = [bot(1, limits(3, 1)), bot(2, limits(3, 1))];
  const other = bot(3, { ...limits(3, 1), serverConfigId: 2 });
  await a.startVideoStream('a.mp4');
  await other.startVideoStream('a.mp4');
  const err: any = await b.startVideoStream('b.mp4').then(() => assert.fail('was not refused'), (e) => e);
  assert.deepEqual([err.code, err.details, err.limit], ['VIDEO_STREAM_SERVER_LIMIT', 'Name 1', { max: 1, hidden: 0 }]);
  assert.match(err.message, /at a time on this server/);
  await Promise.all([a.stopVideoStream(), other.stopVideoStream()]);
});

test('an older sidecar keeps to one stream: the second is refused with the reason and does not reach the first', async () => {
  version = { version: '4.0.1' };
  const [a, b] = [bot(1, limits(2)), bot(2, limits(2))];
  await a.startVideoStream('a.mp4');
  const err: any = await b.startVideoStream('b.mp4').then(() => assert.fail('was not refused'), (e) => e);
  assert.deepEqual([err.statusCode, err.code, err.details], [409, 'VIDEO_SIDECAR_OUTDATED', '4.0.1']);
  assert.match(err.message, /update it to 4\.1\.0 or newer/);
  assert.deepEqual(calls, ['1 /source a.mp4']);
  await a.stopVideoStream();
  await b.startVideoStream('b.mp4'); // alone it works as before
  await b.stopVideoStream();
});

test('a restarted sidecar ends every stream that ran in it, an unreachable one after 30 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const check = async () => { t.mock.timers.tick(5000); await new Promise((r) => setTimeout(r, 50)); };
  const [a, b] = [bot(1, limits(2)), bot(2, limits(2))];
  await Promise.all([a.startVideoStream('a.mp4'), b.startVideoStream('b.mp4')]);
  await check();
  assert.deepEqual([a.videoStreaming, b.videoStreaming], [true, true]);
  const both = Promise.all([ended(a), ended(b)]);
  startedAt = 2000;
  await check();
  await both;

  await a.startVideoStream('a.mp4'); // the restarted one is the right one now
  t.mock.method(SidecarClient.prototype, 'getHealth', async () => { throw new Error('gone'); });
  const last = ended(a);
  for (let i = 0; i < 5; i++) await check();
  assert.equal(a.videoStreaming, true);
  await check();
  await last;
});

test('a viewer the sidecar has no port for is turned away instead of left waiting', async () => {
  const a = bot(1);
  await a.startVideoStream('a.mp4');
  const client = (a as any).client;
  const sent: string[] = [];
  client.sendCommand = (cmd: string) => { sent.push(cmd); };
  peers = { status: 503, body: 'no free UDP port left for another viewer: a viewer needs 4 and only 1 of 50000-50100 are free' };
  client.emit('command', { name: 'notifyjoinstreamrequest', params: { id: 'stream-1-1', clid: '77' } });
  while (sent.length < 2) await new Promise((r) => setTimeout(r, 5));
  assert.match(sent[0], /^respondjoinstreamrequest .*clid=77 .*decision=0/);
  assert.match(sent[1], /^sendtextmessage .*target=77 .*no\\sfree\\sconnection/);
  assert.equal(a.videoViewerCount, 0);
  await assert.rejects(a.getWebRtcOffer(), (e: any) => e.code === 'VIDEO_PORTS_FULL' && /50000-50100/.test(e.message));
  await a.stopVideoStream();
});

test('a client that watches two bots and leaves one keeps the other', async () => {
  const [a, b] = [bot(1, limits(2)), bot(2, limits(2))];
  await Promise.all([a.startVideoStream('a.mp4'), b.startVideoStream('b.mp4')]);
  const tell = (to: VoiceBot, name: string, id: string) => (to as any).client.emit('command', { name, params: { id, clid: '77' } });
  tell(a, 'notifyjoinstreamrequest', 'stream-1-1');
  tell(b, 'notifyjoinstreamrequest', 'stream-2-1');
  while (a.videoViewerCount + b.videoViewerCount < 2) await new Promise((r) => setTimeout(r, 5));
  calls = [];
  for (const each of [a, b]) tell(each, 'notifystreamclientleft', 'stream-1-1'); // TeamSpeak may tell both bots
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([a.videoViewerCount, b.videoViewerCount, calls], [0, 1, ['1 /peer/close 77']]);
  await Promise.all([a.stopVideoStream(), b.stopVideoStream()]);
});

test('whoever was just joining when the stream was stopped is not told that something is broken', async (t) => {
  const a = bot(1);
  await a.startVideoStream('a.mp4');
  let fail!: (err: Error) => void;
  t.mock.method(SidecarClient.prototype, 'createPeer', () => new Promise((_, reject) => { fail = reject; }));
  (a as any).client.emit('command', { name: 'notifyjoinstreamrequest', params: { id: 'stream-1-1', clid: '77' } });
  const sent: string[] = [];
  (a as any).client.sendCommand = (cmd: string) => { sent.push(cmd.split(' ')[0]); };
  const stopped = a.stopVideoStream();
  fail(new Error('Sidecar /peer/create: 500 the stream was ended'));
  await stopped;
  assert.deepEqual(sent, ['stopstream']);
});

test('a sidecar that hangs is noticed, and stopping does not wait for it', async (t) => {
  const real = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => real(ms / 50)); // 5 s become 0.1 s
  const [a, b] = [bot(1), bot(2)];
  await a.startVideoStream('a.mp4');
  hangs = true;
  await assert.rejects(new SidecarClient(process.env.SIDECAR_URL).getHealth(), /does not answer/);
  const begin = Date.now();
  await a.stopVideoStream();
  assert.ok(Date.now() - begin < 2000, `took ${Date.now() - begin} ms`); // 1 s of it is TeamSpeak's
  await assert.rejects(b.startVideoStream('b.mp4'), /does not answer/);
  hangs = false;
  await b.startVideoStream('b.mp4');
  await b.stopVideoStream();
});

test('a failed start frees the sidecar, before and after TeamSpeak confirmed the stream', async (t) => {
  const [a, b] = [bot(1), bot(2)];
  t.mock.method(SidecarClient.prototype, 'waitHealthy', async () => { throw new Error('no sidecar'); }, { times: 1 });
  await assert.rejects(a.startVideoStream('a.mp4'), /no sidecar/);
  await assert.rejects(a.startVideoStream('missing.mp4'), /Local video file not found/);
  await b.startVideoStream('b.mp4');
  await b.stopVideoStream();
});

test('a video that finishes loading after its stream was stopped leaves the next bot alone', async () => {
  let loaded!: () => void;
  const loading = new Promise<void>((resolve) => { loaded = resolve; });
  const [a, b] = [bot(1, { getMaxVideoMinutes: async () => { await loading; return 15; } }), bot(2)];
  const startA = a.startVideoStream('a.mp4');
  while (!a.videoStreaming) await new Promise((r) => setTimeout(r, 5));
  await assert.rejects(b.startVideoStream('b.mp4'), code('VIDEO_STREAM_LIMIT'));
  await Promise.all([a.stopVideoStream(), a.stopVideoStream()]);
  await b.startVideoStream('b.mp4');
  calls = [];
  loaded();
  await assert.rejects(startA, code('VIDEO_STREAM_STOPPED'));
  assert.deepEqual(calls, []);
  assert.equal(b.videoStreaming, true);
  await b.stopVideoStream();
});

test('a bot that loses its connection gives up the sidecar', async () => {
  const [a, b] = [bot(1), bot(2)];
  await a.startVideoStream('a.mp4');
  const stopped = new Promise((resolve) => a.once('videoStreamStopped', resolve));
  (a as any).client.emit('disconnected');
  await stopped;
  assert.equal(a.videoStreaming, false);
  await b.startVideoStream('b.mp4');
  assert.equal(b.videoStreaming, true);
  await b.stopVideoStream();
});

test('without Docker all streams share one sidecar process, and the next one waits until it is gone', async () => {
  const script = path.join(musicDir, 'shared.sh');
  fs.writeFileSync(script, '#!/bin/sh\nexec sleep 20\n', { mode: 0o755 });
  const [one, two] = await Promise.all([sharedSidecarProcess({ binaryPath: script, port: 9871 }), sharedSidecarProcess({ binaryPath: script, port: 9872 })]);
  assert.equal(two, one);
  assert.equal(two.port, 9871);
  const child = (one as any).process;
  void stopSharedSidecarProcess();
  const next = await sharedSidecarProcess({ binaryPath: script });
  assert.notEqual(next, one);
  assert.equal(child.signalCode, 'SIGTERM');
  await stopSharedSidecarProcess();
  assert.equal(next.isRunning(), false);
});

test('a sidecar that dies is noticed although its ffmpeg lives on with the same output', async (t) => {
  const script = path.join(musicDir, 'sidecar.sh');
  fs.writeFileSync(script, '#!/bin/sh\nsleep 20 &\necho $!\nexit 3\n', { mode: 0o755 });
  const proc = new SidecarProcess({ binaryPath: script });
  proc.on('stdout', (pid: string) => t.after(() => { process.kill(Number(pid)); }));
  const exited = new Promise((resolve) => proc.once('exited', resolve));
  const output = new Promise((resolve) => proc.once('stdout', resolve));
  proc.start();
  assert.deepEqual(await Promise.race([Promise.all([exited, output]), new Promise((r) => setTimeout(r, 3000, 'not noticed'))]).then((r: any) => r[0]), 3);
});
