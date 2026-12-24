// One sidecar, one source: a second bot's video stream must be refused and leave the running one alone.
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

/** What the shared sidecar was told, in order: "/source a.mp4", "/source/stop". */
let calls: string[] = [];
const sidecar = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url === '/source') calls.push(`/source ${path.basename(JSON.parse(body).source)}`);
    if (req.url === '/source/stop') calls.push('/source/stop');
    res.end('{}');
  });
});
await new Promise<void>((resolve) => sidecar.listen(0, '127.0.0.1', resolve));
process.env.SIDECAR_URL = `http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`;
after(() => { sidecar.close(); fs.rmSync(musicDir, { recursive: true, force: true }); });

const { VoiceBot, VideoStreamBusyError } = await import('./voice-bot.js');
const { SidecarClient } = await import('./streaming/sidecar-client.js');
const { SidecarProcess } = await import('./streaming/sidecar-process.js');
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

beforeEach(() => { calls = []; });

test('of two simultaneous starts one streams, the other is refused by name, and a stop frees the sidecar', async () => {
  const [a, b] = [bot(1), bot(2)];
  const [first, second] = await Promise.allSettled([a.startVideoStream('a.mp4'), b.startVideoStream('b.mp4')]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  const err = (second as PromiseRejectedResult).reason;
  assert.ok(err instanceof VideoStreamBusyError);
  assert.deepEqual([err.statusCode, err.code, err.details], [409, 'VIDEO_STREAM_BUSY', 'Name 1']);
  assert.match(err.message, /"Nick 1" is already streaming/);
  // The refused bot has nothing to stop and must not reach the sidecar
  await b.stopVideoStream();
  await assert.rejects(b.startVideoStream('b.mp4'), code('VIDEO_STREAM_BUSY'));
  await assert.rejects(a.startVideoStream('b.mp4'), code('VIDEO_STREAM_ACTIVE'));
  assert.deepEqual(calls, ['/source a.mp4']);
  assert.equal(a.videoStreaming, true);

  await a.stopVideoStream();
  await b.startVideoStream('b.mp4');
  assert.deepEqual(calls, ['/source a.mp4', '/source/stop', '/source b.mp4']);
  await b.stopVideoStream();
});

test('a bot on another virtual server is not named unless the caller decides so', async () => {
  const a = bot(1);
  await a.startVideoStream('a.mp4');
  for (const other of [bot(2, { serverConfigId: 2 }), bot(3, { serverPort: 9988 })]) {
    const err: any = await other.startVideoStream('b.mp4').then(() => assert.fail('was not refused'), (e) => e);
    assert.deepEqual([err.code, err.details], ['VIDEO_STREAM_BUSY_ELSEWHERE', undefined]);
    assert.doesNotMatch(err.message, /Name 1|Nick 1/);
    assert.deepEqual(err.holder, { serverConfigId: 1, voicePort: 9987 });
    assert.deepEqual([err.named().code, err.named().details], ['VIDEO_STREAM_BUSY', 'Name 1']);
  }
  await a.stopVideoStream();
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
  await assert.rejects(b.startVideoStream('b.mp4'), code('VIDEO_STREAM_BUSY'));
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
  await b.startVideoStream('b.mp4');
  await b.stopVideoStream();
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
