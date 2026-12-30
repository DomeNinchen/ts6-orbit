import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BotEngine } from '../bot-engine/engine.js';
import { flowFigures, isReady, sshRows } from './system-status.js';

const engine = (isRunning: boolean) => ({ isRunning }) as BotEngine;
const database = (read: () => Promise<unknown>) => ({ appSetting: { findFirst: read } }) as any;

test('ready needs a database that can be read and a running flow engine', async () => {
  const readable = database(async () => null);
  assert.equal(await isReady(readable, engine(true)), true);
  assert.equal(await isReady(readable, engine(false)), false);
  assert.equal(await isReady(database(async () => { throw new Error('database is locked'); }), engine(true)), false);
  assert.equal(await isReady(undefined, undefined), false);
});

test('the SSH rows: one per virtual server of flows and journal, one for a connection nothing watches', () => {
  const flows = { state: 'connected' as const, commandListeners: 2, commandListenersConnected: 1 };
  const watched = { connectionName: 'A', mode: 'events' as const, problem: null, openSessions: 0, lastSyncAt: null };
  const rows = sshRows(
    [{ id: 1, name: 'A' }, { id: 2, name: 'B' }, { id: 3, name: 'C' }],
    [{ configId: 1, sid: 2, flows }, { configId: 2, sid: 1, flows }],
    [
      { ...watched, configId: 1, virtualServerId: 1, ssh: { state: 'reconnecting', detail: 'ECONNREFUSED' } },
      { ...watched, configId: 1, virtualServerId: 2, ssh: { state: 'connected' } },
      { ...watched, configId: 2, virtualServerId: 0, ssh: { state: 'noLogin' } },
    ],
  );
  assert.deepEqual(rows.map((r) => [r.connectionName, r.sid, r.flows.state, r.journal.state]), [
    ['A', 1, 'unused', 'reconnecting'],
    ['A', 2, 'connected', 'connected'],
    ['B', 1, 'connected', 'noLogin'],
    ['C', null, 'unused', 'unused'],
  ]);
  assert.equal(rows[1].flows.commandListeners, 2);
});

test('the flow figures: totals, and each virtual server with its own flows and dropped triggers', () => {
  const figures = flowFigures(
    [{ configId: 1, sid: 1 }, { configId: 1, sid: 1 }, { configId: 2, sid: 1 }],
    // The flow of 1:2 is switched off by now; its dropped triggers still count.
    [{ configId: 1, sid: 1, count: 5 }, { configId: 1, sid: 2, count: 1 }, { configId: 1, sid: 1, count: 2 }],
  );
  assert.deepEqual(figures, {
    flows: 3, dropped24h: 8,
    servers: [
      { configId: 1, sid: 1, flows: 2, dropped24h: 7 },
      { configId: 2, sid: 1, flows: 1, dropped24h: 0 },
      { configId: 1, sid: 2, flows: 0, dropped24h: 1 },
    ],
  });
});
