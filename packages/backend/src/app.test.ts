import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

// Nothing may land in /data/music, the default of MUSIC_DIR. It is read at import, so the import comes after this.
const musicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-app-test-'));
process.env.MUSIC_DIR ||= musicDir;
const { createApp } = await import('./app.js');

const app = createApp();
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(() => {
  server.close();
  fs.rmSync(musicDir, { recursive: true, force: true });
});

test('the open health check names the running process by a random id and says nothing else about it', async () => {
  const ask = async () => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/health`)).json() as Promise<Record<string, string>>;
  const [first, second] = [await ask(), await ask()];
  assert.deepEqual(Object.keys(first).sort(), ['bootId', 'status', 'timestamp']);
  assert.match(first.bootId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/); // v4: no time in it
  assert.equal(second.bootId, first.bootId);
});

test('the open readiness check says ready or not, without naming what is missing', async () => {
  const ask = async () => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ready`);
    return [res.status, await res.json()];
  };
  app.locals.prisma = { appSetting: { findFirst: async () => null } };
  app.locals.botEngine = { isRunning: true };
  assert.deepEqual(await ask(), [200, { status: 'ready' }]);
  app.locals.botEngine = { isRunning: false };
  assert.deepEqual(await ask(), [503, { status: 'not ready' }]);
});
