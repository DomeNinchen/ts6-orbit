// Every music bot has an encoder, and all of them share the memory of the Opus library.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AudioPipeline, BYTES_PER_FRAME } from './pipeline.js';

test('120 bots in one backend: every one can play and sounds as if it were alone, also one that played before the others came', () => {
  const frames = [0, 1, 2].map((f) => {
    const pcm = Buffer.alloc(BYTES_PER_FRAME);
    for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round(9000 * Math.sin((f * BYTES_PER_FRAME + i) / 50)), i);
    return pcm;
  });
  const [single, first] = [new AudioPipeline(), new AudioPipeline()];
  const alone = frames.map((pcm) => single.encodeFrame(pcm, 100));
  const heard = [[first.encodeFrame(frames[0], 100)]];
  const bots = [first, ...Array.from({ length: 119 }, () => new AudioPipeline())];
  // One after the other in every frame, as they play at the same time
  for (const pcm of frames) {
    bots.forEach((bot, i) => { if (bot !== first || pcm !== frames[0]) (heard[i] ??= []).push(bot.encodeFrame(pcm, 100)); });
  }
  const text = (sound: Buffer[]) => Buffer.concat(sound).toString('base64');
  assert.equal(heard.length, 120);
  assert.deepEqual([...new Set(heard.map(text))], [text(alone)]);
});
