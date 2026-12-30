import { test } from 'node:test';
import assert from 'node:assert/strict';
import { instancesOf, isServerOffline, unreadableServers } from '../src/lib/server-status.ts';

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

test('unreadableServers: keeps the known servers without figures, else names the connection; both say why', () => {
  const stats = { onlineUsers: 1, maxClients: 32, channelCount: 3, uptime: 60, ping: 5, version: '6' };
  const offline = answer(502, { code: -1 });
  assert.deepEqual(unreadableServers([{ sid: 2, port: 9988, name: 'Lobby', state: 'online', stats }], 'Home', offline), [{ sid: 2, port: 9988, name: 'Lobby', state: 'unreachable', error: offline, stats: null }]);
  assert.deepEqual(unreadableServers(undefined, 'Home', offline), [{ sid: null, port: null, name: 'Home', state: 'unreachable', error: offline, stats: null }]);
  assert.equal(unreadableServers(undefined, 'Home', new Error('Network Error'))[0].state, 'unknown');
  // A connection on which this user may see no virtual server stays empty.
  assert.deepEqual(unreadableServers([], 'Home', offline), []);
});

test('instancesOf: one entry per connection, counting the virtual servers that run', () => {
  const server = (configId: number, sid: number | null, state: 'online' | 'stopped' | 'unknown' | 'unreachable' | 'loading') =>
    ({ configId, connection: `C${configId}`, sid, port: null, name: `VS${sid}`, state, stats: null });
  const instances = instancesOf([server(2, 1, 'online'), server(1, 1, 'online'), server(2, 3, 'unknown'), server(3, null, 'loading'), server(2, 2, 'stopped'), server(4, 1, 'stopped'), server(5, 1, 'unreachable')]);
  assert.deepEqual(instances.map((i) => [i.name, i.state, i.online, i.total]), [
    ['C2', 'online', 2, 3],
    ['C1', 'online', 1, 1],
    // It listed its virtual servers, so the instance itself runs.
    ['C4', 'online', 0, 1],
    ['C3', 'loading', 1, 1],
    ['C5', 'unreachable', 1, 1],
  ]);
});
