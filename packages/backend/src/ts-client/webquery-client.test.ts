import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tsApiErrorFrom, WebQueryClient } from './webquery-client.js';

// Nothing listens there: a request that took the proxy of the environment would fail.
process.env.HTTP_PROXY = 'http://127.0.0.1:9';

test("an error keeps what TeamSpeak adds to it: the missing permission and the extra message", () => {
  // As answered by TS6 6.0.0-beta15 while its flood protection blocked the address
  const blocked = tsApiErrorFrom({ code: 3329, message: 'connection failed, you are banned', extra_message: 'you may retry in 529 seconds' });
  assert.equal(blocked.code, 3329);
  assert.equal(blocked.message, 'connection failed, you are banned - you may retry in 529 seconds');
  const right = tsApiErrorFrom({ code: 2568, message: 'insufficient client permissions', failed_permission: 'i_client_needed_ban_power' });
  assert.equal(right.message, 'insufficient client permissions');
  assert.equal(right.failedPermission, 'i_client_needed_ban_power');
});

// TeamSpeak hangs up on a long request line, so a long channel description must not be part of the URL.
test('long values travel in a JSON body, short ones in the URL as before', async () => {
  const seen: { method: string; urlLength: number; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method!, urlLength: req.url!.length, body });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ body: [], status: { code: 0, message: 'ok' } }));
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new WebQueryClient('127.0.0.1', (server.address() as AddressInfo).port, 'key');
  try {
    const long = { cid: 5, channel_description: 'ü'.repeat(4096) };
    await client.execute(1, 'channeledit', { cid: 5, channel_topic: 'x' });
    await client.execute(1, 'channeledit', { ...long, channel_topic: undefined });
    await client.executePost(1, 'channeledit', long);
    assert.deepEqual(seen.map((r) => r.method), ['GET', 'POST', 'POST']);
    assert.ok(seen.every((r) => r.urlLength < 100));
    assert.deepEqual(seen.slice(1).map((r) => JSON.parse(r.body)), [long, long]);
  } finally {
    client.destroy();
    server.close();
  }
});
