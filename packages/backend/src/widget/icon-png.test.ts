import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { deflateSync } from 'node:zlib';
import { crc32 } from '../utils/crc32.js';
import { smallPng } from './icon-png.js';

const skip = spawnSync('prlimit', ['ffmpeg', '-version']).status !== 0 && 'ffmpeg or prlimit is missing';
const RED = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGP4z8DwnwGMgRQAH+4D/dJQfRoAAAAASUVORK5CYII=', 'base64');
const svg = (body: string, size = 64) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${size}" height="${size}">${body}</svg>`);
const bytes = (uri: string) => Buffer.from(uri.split(',')[1], 'base64');
/** Width and height from the PNG header. */
const size = (uri: string) => [bytes(uri).readUInt32BE(16), bytes(uri).readUInt32BE(20)];
const chunk = (name: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(name), data]);
  const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(data.length);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, sum]);
};

test('an icon becomes a PNG of at most 32 px', { skip }, async () => {
  assert.deepEqual(size(await smallPng({ data: RED, type: 'image/png' })), [2, 2]);
  assert.deepEqual(size(await smallPng({ data: svg('<rect width="64" height="64" fill="red"/>'), type: 'image/svg+xml' })), [32, 32]);
});

test('a crafted icon is refused within the limits', { skip }, async () => {
  // each group shows the one before it ten times: 10^9 rectangles to draw
  const bomb = Array.from({ length: 9 }, (_, i) => `<g id="g${i + 1}">${`<use xlink:href="#g${i}"/>`.repeat(10)}</g>`).join('');
  await Promise.all([
    assert.rejects(smallPng({ data: svg(`<g id="g0"><rect width="9" height="9"/></g>${bomb}`), type: 'image/svg+xml' })),
    assert.rejects(smallPng({ data: svg('<rect width="9" height="9"/>', 20_000), type: 'image/svg+xml' })),
    assert.rejects(smallPng({ data: Buffer.from('no picture'), type: 'image/png' })),
  ]);
});

test('nothing but the pixels gets through: no colour profile, however well it is packed', { skip }, async () => {
  const profile = Buffer.alloc(4_000_000);
  profile.write('acsp', 36);
  const headEnd = 8 + 25; // signature and IHDR
  const icon = Buffer.concat([RED.subarray(0, headEnd), chunk('iCCP', Buffer.concat([Buffer.from('p\0\0'), deflateSync(profile)])), RED.subarray(headEnd)]);
  const png = bytes(await smallPng({ data: icon, type: 'image/png' }));
  assert.ok(icon.includes('iCCP') && !png.includes('iCCP') && png.length < 500, `${png.length} bytes`);
});
