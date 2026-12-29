import { test } from 'node:test';
import assert from 'node:assert/strict';
import { messageServers, parseServerMessage } from './server-message.js';

// Connection 1 has a running, a stopped and an "online virtual" server; connection 2 does not answer.
function stand() {
  const calls: string[] = [];
  const list = [[1, 'Main', 'online'], [2, 'Old', 'offline'], [3, 'Touched', 'online virtual']]
    .map(([id, name, status]) => ({ virtualserver_id: String(id), virtualserver_name: name, virtualserver_status: status }));
  const pool = {
    getClient: (id: number) => {
      if (id === 2) throw new Error('connection 2 is not available');
      return {
        execute: async (sid: number, cmd: string, params?: Record<string, unknown>) => {
          if (cmd === 'serverlist') return list;
          calls.push(`${sid} ${cmd}${params ? ` ${params.targetmode} ${params.msg}` : ''}`);
          return cmd === 'whoami' ? [{ client_nickname: 'Orbit' }] : {};
        },
      };
    },
  };
  const prisma = { tsServerConfig: { findMany: async () => [{ id: 1, name: 'Home' }, { id: 2, name: 'Away' }] } };
  const targets = [[1, 1], [1, 2], [1, 3], [1, 9], [2, 1]].map(([configId, sid]) => ({ configId, sid }));
  return { calls, run: (dryRun: boolean) => messageServers(prisma as any, pool as any, targets, 'Hello', dryRun) };
}

test('each server has its own result, and one that is not running is never queried', async () => {
  const { calls, run } = stand();
  const outcomes = await run(false);
  assert.deepEqual(outcomes.map((o) => [o.name, o.status, o.reason ?? o.message ?? o.sender]), [
    ['Home / Main', 'ok', 'Orbit'],
    ['Home / Old', 'skipped', 'server-stopped'],
    ['Home / Touched', 'skipped', 'server-stopped'],
    ['Home / #9', 'skipped', 'not-found'],
    ['Away / #1', 'failed', 'connection 2 is not available'],
  ]);
  assert.deepEqual(calls, ['1 whoami', '1 sendtextmessage 3 Hello']);
});

test('the preview says the same and sends nothing', async () => {
  const { calls, run } = stand();
  assert.deepEqual((await run(true)).map((o) => o.status), ['ok', 'skipped', 'skipped', 'skipped', 'failed']);
  assert.deepEqual(calls, ['1 whoami']);
});

test('a request names a text TeamSpeak takes and valid targets, each once', () => {
  const targets = [{ configId: 1, sid: 1 }, { configId: 1, sid: 1, extra: 'x' }];
  assert.deepEqual(parseServerMessage({ msg: 'ü'.repeat(4096), targets }).targets, [{ configId: 1, sid: 1 }]);
  assert.throws(() => parseServerMessage({ msg: 'ü'.repeat(4097), targets }), /8192 bytes/);
  for (const bad of [{ targets }, { msg: ' ', targets }, { msg: 'x' }, { msg: 'x', targets: [] }, { msg: 'x', targets: [{ configId: 1, sid: 0 }] }, { msg: 'x', targets: [null] }, undefined]) {
    assert.throws(() => parseServerMessage(bad));
  }
});
