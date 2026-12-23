import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isServerOffline } from '../src/lib/server-status.ts';

const answer = (status: number, data: unknown) => ({ response: { status, data } });

test('isServerOffline: TeamSpeak did not answer', () => {
  assert.equal(isServerOffline(answer(502, { error: 'TeamSpeak API Error', code: -1, details: 'connect ECONNREFUSED' })), true);
});

test('isServerOffline: failures that say nothing about the server', () => {
  assert.equal(isServerOffline(null), false);
  assert.equal(isServerOffline(new Error('Network Error')), false); // our own backend is away
  assert.equal(isServerOffline(answer(502, '<html>Bad Gateway</html>')), false); // nginx in front of it
  assert.equal(isServerOffline(answer(502, { error: 'TeamSpeak API Error', code: 5122 })), false); // invalid apikey
  assert.equal(isServerOffline(answer(409, { code: 'CONNECTION_UNAVAILABLE' })), false);
  assert.equal(isServerOffline(answer(403, { error: 'No access' })), false);
});
