import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { iconPng } from './icon-png.js';

const skip = spawnSync('prlimit', ['ffmpeg', '-version']).error || spawnSync('ffmpeg', ['-version']).error ? 'ffmpeg or prlimit is missing' : false;
const RED = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGP4z8DwnwGMgRQAH+4D/dJQfRoAAAAASUVORK5CYII=', 'base64');
const svg = (body: string, size = 64) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${size}" height="${size}">${body}</svg>`);
/** Width and height from the PNG header. */
const size = (uri: string | null) => { const png = Buffer.from(uri!.split(',')[1], 'base64'); return [png.readUInt32BE(16), png.readUInt32BE(20)]; };

test('an icon becomes a PNG of at most 32 px, converted once', { skip }, async () => {
  const small = { data: RED, type: 'image/png' };
  assert.deepEqual(size(await iconPng(small, 1)), [2, 2]);
  assert.equal(iconPng(small, 1), iconPng(small, 1));
  assert.deepEqual(size(await iconPng({ data: svg('<rect width="64" height="64" fill="red"/>'), type: 'image/svg+xml' }, 2)), [32, 32]);
});

test('a crafted icon is refused with a reason in the log, and the next one still works', { skip }, async (t) => {
  const log = t.mock.method(console, 'warn', () => {});
  // each group shows the one before it ten times: 10^9 rectangles to draw
  const bomb = Array.from({ length: 9 }, (_, i) => `<g id="g${i + 1}">${`<use xlink:href="#g${i}"/>`.repeat(10)}</g>`).join('');
  const refused = [
    { data: svg(`<g id="g0"><rect width="9" height="9"/></g>${bomb}`), type: 'image/svg+xml' },
    { data: svg('<rect width="9" height="9"/>', 20_000), type: 'image/svg+xml' },
    { data: Buffer.from('no picture'), type: 'image/png' },
  ];
  const results = await Promise.all([...refused.map((icon, i) => iconPng(icon, i)), iconPng({ data: RED, type: 'image/png' }, 9)]);
  assert.deepEqual(results.map((r) => r !== null), [false, false, false, true]);
  assert.equal(log.mock.callCount(), 3);
  assert.match(String(log.mock.calls[0].arguments[0]), /^\[Widget\] icon 0 is left out of the widget image: \S/);
});
