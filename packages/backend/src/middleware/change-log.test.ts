import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, type AddressInfo } from 'node:net';
import express from 'express';
import { flushChangeLog } from '../utils/change-log.js';
import { changeLogMiddleware } from './change-log.js';

test('a change is recorded once, also when the browser is gone before the answer', async () => {
  const rows: any[] = [];
  const app = express();
  app.locals.prisma = { appSetting: { findMany: async () => [] }, uiChangeLog: { createMany: async ({ data }: any) => { rows.push(...data); } } };
  app.use(express.json());
  app.use((req, _res, next) => { (req as any).user = { id: 1, role: 'admin', username: 'boss' }; next(); });
  app.use('/api', changeLogMiddleware);
  let answer = () => {};
  let gone: Promise<void> = Promise.resolve();
  app.post('/api/servers/1/virtual-servers/1/snapshot/migrate', (_req, res) => {
    gone = new Promise((r) => { res.once('close', r); });
    answer = () => { res.locals.bulkOutcomes = [{ id: 1, name: 'VIP', status: 'ok' }]; res.json({ outcomes: [], fill: 'x'.repeat(_req.body.size ?? 0) }); };
    if (_req.body.now) answer();
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const post = (body: object, signal?: AbortSignal) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/servers/1/virtual-servers/1/snapshot/migrate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  const settled = async () => { await new Promise((r) => setTimeout(r, 50)); await flushChangeLog(app.locals.prisma); };
  try {
    assert.equal((await post({ now: true })).status, 200);
    await settled();
    assert.equal(rows.length, 1);
    const tab = new AbortController();
    const before = answer;
    const closed = post({}, tab.signal).catch(() => {});
    while (answer === before) await new Promise((r) => setTimeout(r, 5)); // until the request has arrived
    tab.abort();
    await closed; await gone;
    assert.equal(rows.length, 1, 'still at work: nothing to record yet');
    answer();
    await settled();
    assert.equal(rows.length, 2);
    assert.match(rows[1].changes, /VIP/);
    const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
    const body = JSON.stringify({ now: true, size: 40_000_000 });
    socket.write(`POST /api/servers/1/virtual-servers/1/snapshot/migrate HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    await new Promise((r) => socket.once('data', r));
    socket.destroy();
    await gone;
    await settled();
    assert.equal(rows.length, 3, 'left while the answer was being sent');
  } finally { server.close(); }
});
