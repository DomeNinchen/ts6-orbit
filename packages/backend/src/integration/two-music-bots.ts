// Two music bots of one backend on one TeamSpeak server, heard by a real client: while the first one is kicked, comes
// back and is stopped, started and given songs, the second one has to play on without a gap. By hand, not in CI: it
// measures audio in real time, which a busy machine disturbs. How to run it: CONTRIBUTING.md.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import OpusScript from 'opusscript';
import { sleep, startBackend, until } from './backend.js';
import { connectUser, raiseFloodLimits, SID, testServer, ts } from './live-server.js';

const FRAME = 960; // samples of 20 ms
const ACCEPTED_GAP_MS = 200; // what the player itself makes up for after a stall (MAX_CATCHUP_MS)

let backend: Awaited<ReturnType<typeof startBackend>>;
let listener: Awaited<ReturnType<typeof connectUser>>;
// One decoder per bot: from three on, opusscript writes the sound of one into another one's memory.
const bots: { id: number; name: string; tone: number; song: number; decoder: OpusScript }[] = [];

/** A mono WAV file with one tone. */
function toneWav(hz: number, seconds: number): Buffer {
  const size = seconds * 48000 * 2;
  const wav = Buffer.alloc(44 + size);
  wav.write('RIFF    WAVEfmt ');
  wav.write('data', 36);
  for (const [at, value] of [[4, 36 + size], [16, 16], [24, 48000], [28, 96000], [40, size]]) wav.writeUInt32LE(value, at);
  for (const [at, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) wav.writeUInt16LE(value, at); // PCM, one channel, 16 bit
  for (let i = 0; i < size / 2; i++) wav.writeInt16LE(Math.round(4000 * Math.sin((2 * Math.PI * hz * i) / 48000)), 44 + i * 2);
  return wav;
}

/** What arrived from one TeamSpeak client: when, with which packet number, and the sound itself. */
class Heard {
  packets = 0;
  lost = 0;
  /** Places where the tone jumps: audio was left out or repeated. */
  jumps = 0;
  longestGap = 0;
  lastAt = 0;
  private lastId = -1;
  private phase: number | null = null;
  constructor(private readonly tone: number, private readonly decoder: OpusScript) {}

  add(id: number, opus: Buffer): void {
    const now = performance.now();
    if (this.lastAt) this.longestGap = Math.max(this.longestGap, now - this.lastAt);
    if (this.lastId >= 0) this.lost += ((id - this.lastId - 1) & 0xffff);
    this.lastAt = now;
    this.lastId = id;
    this.packets++;
    const pcm = this.decoder.decode(opus);
    let re = 0, im = 0;
    for (let i = 0; i < FRAME; i++) {
      const angle = (2 * Math.PI * this.tone * i) / 48000, sample = pcm.readInt16LE(i * 4);
      re += sample * Math.cos(angle);
      im -= sample * Math.sin(angle);
    }
    if (Math.hypot(re, im) < 2e5) { this.phase = null; return; } // no tone (yet)
    const phase = Math.atan2(im, re);
    if (this.phase !== null) {
      const turn = phase - this.phase - 2 * Math.PI * this.tone * 0.02;
      if (Math.abs(Math.atan2(Math.sin(turn), Math.cos(turn))) > 0.5) this.jumps++;
    }
    this.phase = phase;
  }
  /** Starts a new measurement in the middle of the sound. */
  reset(): void { this.packets = this.lost = this.jumps = this.longestGap = 0; }
  toString(): string { return `${this.packets} packets, ${this.lost} lost, ${this.jumps} jumps, longest gap ${Math.round(this.longestGap)} ms`; }
}
const heard = new Map<number, Heard>();

/** A bot adds the title to its name while it plays. */
const clidOf = async (name: string) => Number((await ts.execute(SID, 'clientlist')).find((c: { client_nickname: string }) => c.client_nickname.startsWith(name))?.clid ?? 0);
const state = (bot: number) => backend.api('GET', `/music-bots/${bots[bot].id}/state`);
/** Plays the bot's song and returns what is heard of it, once there is something. */
async function play(bot: number): Promise<Heard> {
  await backend.api('POST', `/music-bots/${bots[bot].id}/play`, { songId: bots[bot].song });
  return hear(bot);
}
async function hear(bot: number): Promise<Heard> {
  const clid = await until(() => clidOf(bots[bot].name), Boolean, `${bots[bot].name} on the server`);
  const sound = new Heard(bots[bot].tone, bots[bot].decoder);
  heard.set(clid, sound);
  await until(() => sound.packets > 25, Boolean, `the sound of ${bots[bot].name}`);
  return sound;
}

before(async () => {
  await raiseFloodLimits(); // two bots and a listener from one address use up what TeamSpeak allows, a reconnect would be refused
  backend = await startBackend();
  const { webqueryPort, voicePort } = testServer(1);
  const server = await backend.addServer('two bots', webqueryPort);
  const dir = path.join(backend.musicDir, 'music');
  fs.mkdirSync(dir, { recursive: true });
  const tones = [440, 880];
  for (const tone of tones) fs.writeFileSync(path.join(dir, `tone-${tone}.wav`), toneWav(tone, 300));
  await backend.api('POST', `/servers/${server}/music-library/scan`);
  const songs: { id: number; title: string }[] = await backend.api('GET', `/servers/${server}/music-library/songs`);
  const made = await Promise.all(tones.map((tone) => backend.api('POST', '/music-bots', { name: `Bot ${tone}`, nickname: `Bot ${tone}`, serverConfigId: server, voicePort })));
  tones.forEach((tone, i) => bots.push({ id: made[i].id, name: `Bot ${tone}`, tone, song: songs.find((s) => s.title.includes(String(tone)))!.id, decoder: new OpusScript(48000, 2) }));
  listener = await connectUser('Listener');
  // From TeamSpeak: packet number (2), speaking client (2), codec (1), Opus; without Opus the client stopped talking.
  listener.client.on('voice', (d: Buffer) => { if (d.length > 5) heard.get(d.readUInt16BE(2))?.add(d.readUInt16BE(0), d.subarray(5)); });
  for (const bot of bots) await backend.api('POST', `/music-bots/${bot.id}/start`);
});
after(async () => {
  await backend?.close();
  await listener?.close();
  ts.destroy();
});

test('one bot is kicked, comes back, is stopped and started: the other one plays on without a gap', async (t) => {
  await play(0);
  const other = await play(1);
  const clid = await clidOf(bots[1].name);
  other.reset();
  await sleep(5000);
  t.diagnostic(`both undisturbed: ${other}`);
  assert.ok(other.packets > 200, `${other}`);

  const undisturbed = async (what: string, act: () => Promise<unknown>) => {
    other.reset();
    const since = performance.now();
    await act();
    await sleep(2000);
    const seconds = (performance.now() - since) / 1000;
    t.diagnostic(`${what}: ${other} in ${seconds.toFixed(1)} s`);
    assert.deepEqual([other.lost, other.jumps], [0, 0], `${what}: ${other}`);
    assert.ok(other.longestGap < ACCEPTED_GAP_MS, `${what}: ${other}`);
    assert.ok(Math.abs(other.packets - seconds * 50) < 15, `${what}: ${other} in ${seconds.toFixed(1)} s`);
  };
  await undisturbed('the first one is kicked, comes back by itself and plays on', async () => {
    const before = await clidOf(bots[0].name);
    const { position: cutOffAt } = await state(0);
    await ts.execute(SID, 'clientkick', { clid: before, reasonid: 5, reasonmsg: 'Test' });
    await until(async () => { const now = await clidOf(bots[0].name); return now && now !== before; }, Boolean, 'the reconnect');
    const { position } = await until(() => state(0), (s) => s.status === 'playing' && s.position > 0, 'the first bot to play on');
    assert.ok(position > cutOffAt - 0.5 && position < cutOffAt + 2, `cut off at ${cutOffAt} s, went on at ${position} s`);
    await hear(0);
  });
  await undisturbed('the first one gets a song and skips', async () => { await play(0); await backend.api('POST', `/music-bots/${bots[0].id}/skip`); });
  await undisturbed('the first one is stopped and started', async () => {
    await backend.api('POST', `/music-bots/${bots[0].id}/stop`);
    await until(async () => !(await clidOf(bots[0].name)), Boolean, 'the first bot to be gone');
    await backend.api('POST', `/music-bots/${bots[0].id}/start`);
    await play(0);
  });

  assert.equal(await clidOf(bots[1].name), clid, 'the second bot never lost its connection');
  const { status, nowPlaying } = await state(1);
  assert.deepEqual([status, nowPlaying.id], ['playing', String(bots[1].song)]);
});
