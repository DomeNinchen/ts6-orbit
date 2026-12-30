import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSteps } from './run-steps.js';

test('a step that fails is named in the log, and the others still run in their order', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const ran: string[] = [];
  const later = (name: string, ms: number) => async () => { await new Promise((r) => setTimeout(r, ms)); ran.push(name); };
  const ok = await runSteps('Shutdown', {
    engine: later('engine', 20),
    bots: async () => { throw new Error('no answer'); },
    sampler: () => { throw 'odd'; },
    database: later('database', 0),
  });
  assert.equal(ok, false);
  assert.deepEqual(ran, ['engine', 'database']);
  assert.deepEqual(errors.mock.calls.map((c) => c.arguments[0]), ['Shutdown: bots failed: no answer', 'Shutdown: sampler failed: odd']);
  assert.equal(await runSteps('Shutdown', { nothing: () => undefined }), true);
});
