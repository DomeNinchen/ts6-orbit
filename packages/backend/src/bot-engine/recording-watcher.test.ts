import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RecordingWatcher, recordingChanges, recordingExclusion, type RecordingChange } from './recording-watcher.js';

const row = (clid: string, rec: '0' | '1', extra: Record<string, string> = {}) => ({
  clid, cid: '5', client_database_id: `db${clid}`, client_nickname: `N${clid}`, client_type: '0',
  client_unique_identifier: `u${clid}`, client_servergroups: '8', client_is_recording: rec, client_away: '0', ...extra,
});
const kinds = (changes: RecordingChange[]) => changes.map((c) => `${c.kind}:${c.data.clid}`);

test('recording changes: 0->1 starts, 1->0 stops, no change gives nothing', () => {
  let { changes, next } = recordingChanges(new Map(), [row('3', '0'), row('4', '0')]);
  assert.deepEqual(changes, []); // positive control: nothing changes, nothing fires
  ({ changes, next } = recordingChanges(next, [row('3', '1'), row('4', '0')]));
  assert.deepEqual(kinds(changes), ['started:3']);
  // The event carries what kick/move/poke/message need, as strings, and nothing else.
  assert.deepEqual(changes[0].data, {
    clid: '3', cid: '5', client_database_id: 'db3', client_nickname: 'N3', client_unique_identifier: 'u3', client_servergroups: '8', client_is_recording: '1',
  });
  ({ changes, next } = recordingChanges(next, [row('3', '1'), row('4', '0')]));
  assert.deepEqual(changes, []); // still recording: no second start
  ({ changes, next } = recordingChanges(next, [row('3', '0'), row('4', '0')]));
  assert.deepEqual(kinds(changes), ['stopped:3']);
  assert.equal(changes[0].data.client_is_recording, '0');
  assert.equal(next.size, 0);
});

test('recording changes: first look counts running recordings as started, never as stopped', () => {
  const { changes } = recordingChanges(null, [row('3', '1'), row('4', '0')]);
  assert.deepEqual(kinds(changes), ['started:3']);
});

test('recording changes: leaving while recording gives no stop; a reused clid is a new client', () => {
  let { next } = recordingChanges(null, [row('3', '1')]);
  let changes: RecordingChange[];
  ({ changes, next } = recordingChanges(next, []));
  assert.deepEqual(changes, []);
  ({ next } = recordingChanges(null, [row('3', '1')]));
  ({ changes } = recordingChanges(next, [row('3', '1', { client_unique_identifier: 'other' })]));
  assert.deepEqual(kinds(changes), ['started:3']);
});

test('recording changes: query clients never count', () => {
  const { changes, next } = recordingChanges(null, [row('9', '1', { client_type: '1' })]);
  assert.deepEqual(changes, []);
  assert.equal(next.size, 0);
});

test('recording exclusion: server groups (any of the client\'s) and channels, with spaces', () => {
  const data = { clid: '3', cid: '5', client_servergroups: '8,12' };
  assert.equal(recordingExclusion({}, data), null);
  assert.equal(recordingExclusion({ excludeServerGroups: '6, 9', excludeChannels: '7' }, data), null);
  assert.equal(recordingExclusion({ excludeServerGroups: '6, 12' }, data)?.key, 'client_servergroups');
  assert.equal(recordingExclusion({ excludeChannels: ' 4 ,5' }, data)?.key, 'cid');
  // "1" must not match group 12 or channel 15
  assert.equal(recordingExclusion({ excludeServerGroups: '1', excludeChannels: '1' }, { ...data, cid: '15' }), null);
});

test('watcher: one clientlist per tick, fires changes, stops reading once nothing needs it', async () => {
  const calls: string[] = [];
  let rows = [row('3', '1')];
  const client = { execute: async (sid: number, cmd: string, params?: Record<string, unknown>) => { calls.push(`${sid}:${cmd}:${Object.keys(params ?? {}).join(' ')}`); return rows; } };
  const fired: string[] = [];
  const w = new RecordingWatcher(() => client, (configId, sid, c) => fired.push(`${configId}:${sid}:${c.kind}:${c.data.clid}`), 100);
  w.sync(new Set(['1:1']));
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(calls, ['1:clientlist:-voice -uid -groups']);
  assert.deepEqual(fired, ['1:1:started:3']);
  assert.deepEqual(w.recording(1, 1)?.map((d) => d.clid), ['3']);
  rows = [row('3', '0')];
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(fired.includes('1:1:stopped:3'));
  w.sync(new Set());
  const after = calls.length;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(calls.length, after);
  assert.equal(w.recording(1, 1), null);
});

test('watcher: a failed read keeps the state, so nothing fires twice afterwards', async () => {
  let fail = false;
  const client = { execute: async () => { if (fail) throw new Error('down'); return [row('3', '1')]; } };
  const fired: string[] = [];
  const w = new RecordingWatcher(() => client, (_c, _s, c) => fired.push(c.kind), 15);
  w.sync(new Set(['1:1']));
  await new Promise((r) => setTimeout(r, 5));
  fail = true;
  await new Promise((r) => setTimeout(r, 40));
  fail = false;
  await new Promise((r) => setTimeout(r, 40));
  w.stopAll();
  assert.deepEqual(fired, ['started']);
});
