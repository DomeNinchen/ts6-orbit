import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isServerOffline, unreadableServers } from '../src/lib/server-status.ts';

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

test('unreadableServers: keeps the known servers without figures, else names the connection', () => {
  const stats = { onlineUsers: 1, maxClients: 32, channelCount: 3, uptime: 60, ping: 5, version: '6' };
  const offline = answer(502, { code: -1 });
  assert.deepEqual(unreadableServers([{ sid: 2, name: 'Lobby', state: 'online', stats }], 'Home', offline), [{ sid: 2, name: 'Lobby', state: 'unreachable', stats: null }]);
  assert.deepEqual(unreadableServers(undefined, 'Home', offline), [{ sid: null, name: 'Home', state: 'unreachable', stats: null }]);
  assert.equal(unreadableServers(undefined, 'Home', new Error('Network Error'))[0].state, 'unknown');
  // A connection on which this user may see no virtual server stays empty.
  assert.deepEqual(unreadableServers([], 'Home', offline), []);
});
