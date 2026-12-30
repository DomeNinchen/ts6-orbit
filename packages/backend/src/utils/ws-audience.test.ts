import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import type { PrismaClient } from '../generated/prisma/client.js';
import { attachWsAudience, sendToAudience, type UpgradeRequest } from './ws-audience.js';

test('a frame that breaks the protocol closes only the socket it came on', async (t) => {
  const prisma = {
    user: { findMany: async () => [{ id: 1, role: 'admin', enabled: true }] },
    userServerAccess: { findMany: async () => [] },
  } as unknown as PrismaClient;
  const wss = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    verifyClient: ({ req }: { req: UpgradeRequest }) => { req.wsUserId = 1; return true; },
  });
  const audience = attachWsAudience(wss, prisma);
  t.after(() => { audience.stop(); for (const c of wss.clients) c.terminate(); wss.close(); });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;

  const good = new WebSocket(url);
  await once(good, 'open');
  const bad = new WebSocket(url);
  const [[response]] = await Promise.all([once(bad, 'upgrade') as Promise<[{ socket: Duplex }]>, once(bad, 'open')]);
  response.socket.write(Buffer.from([0xf1, 0x80, 0, 0, 0, 0])); // reserved bits set
  const [code] = await once(bad, 'close');
  assert.equal(code, 1002);

  const received = once(good, 'message');
  sendToAudience(wss, 'still:here', {}, {});
  assert.equal(JSON.parse(String((await received)[0])).type, 'still:here');
});
