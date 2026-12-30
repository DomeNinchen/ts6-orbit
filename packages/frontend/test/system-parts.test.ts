import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BotConnectionInfo, SystemSshRow, VoiceBotStatus } from '@ts6/common';
import { botCounts, partsOf, partsWithoutServer, type SystemBot } from '../src/lib/system-parts.ts';

const ssh = (configId: number, sid: number | null): SystemSshRow =>
  ({ configId, connectionName: `C${configId}`, sid, flows: { state: 'unused', commandListeners: 0, commandListenersConnected: 0 }, journal: { state: 'unused' } });
const flows = (configId: number, sid: number) => ({ configId, sid, flows: 1, dropped24h: 0 });
const bot = (id: number, serverConfigId: number, voicePort: number, status: VoiceBotStatus = 'stopped', phase?: BotConnectionInfo['phase']) =>
  ({ id, name: `B${id}`, serverConfigId, voicePort, status, connection: phase ? { phase } : null }) as SystemBot;

const parts = {
  ssh: [ssh(1, 1), ssh(1, 7), ssh(2, null), ssh(3, 1)],
  flows: [flows(1, 1), flows(1, 2), flows(1, 7), flows(3, 1), flows(3, 2)],
  bots: [bot(1, 1, 9987), bot(2, 1, 9988), bot(3, 1, 5000), bot(4, 2, 9987), bot(5, 3, 5000)],
};
// Connection 3 never answered, so it stands in for its virtual servers.
const servers = [{ configId: 1, sid: 1, port: 9987 }, { configId: 1, sid: 2, port: 9988 }, { configId: 2, sid: 1, port: 9987 }, { configId: 3, sid: null, port: null }];
const short = (p: typeof parts | ReturnType<typeof partsOf>) => ({ ssh: p.ssh.map((r) => [r.configId, r.sid]), flows: p.flows.map((f) => [f.configId, f.sid]), bots: p.bots.map((b) => b.id) });

test('partsOf: a virtual server gets its own, by id and by voice port', () => {
  assert.deepEqual(short(partsOf(servers[0], parts)), { ssh: [[1, 1]], flows: [[1, 1]], bots: [1] });
  assert.deepEqual(short(partsOf(servers[1], parts)), { ssh: [], flows: [[1, 2]], bots: [2] });
  assert.deepEqual(short(partsOf(servers[2], parts)), { ssh: [[2, null]], flows: [], bots: [4] });
});

test('partsOf: a connection whose virtual servers are not known gets everything of the connection', () => {
  assert.deepEqual(short(partsOf(servers[3], parts)), { ssh: [[3, 1]], flows: [[3, 1], [3, 2]], bots: [5] });
});

test('partsWithoutServer: what no server shows, so that nothing is lost or counted twice', () => {
  const rest = partsWithoutServer(servers, parts);
  assert.deepEqual(short(rest), { ssh: [[1, 7]], flows: [[1, 7]], bots: [3] });
  const shown = [...servers.map((s) => partsOf(s, parts)), rest];
  for (const kind of ['ssh', 'flows', 'bots'] as const) assert.equal(shown.reduce((n, p) => n + p[kind].length, 0), parts[kind].length);
  // Before the first answer nothing is known to be missing.
  assert.deepEqual(short(partsWithoutServer([{ configId: 1, sid: null, port: null }], parts)), { ssh: [], flows: [], bots: [] });
});

test('botCounts: a bot that waits for its next attempt reconnects, one that gave up is disconnected', () => {
  const bots = [bot(1, 1, 1, 'playing'), bot(2, 1, 1, 'paused'), bot(3, 1, 1, 'connected'), bot(4, 1, 1, 'stopped', 'retrying'), bot(5, 1, 1, 'starting', 'connecting'), bot(6, 1, 1, 'stopped', 'failed'), bot(7, 1, 1)];
  assert.deepEqual(botCounts(bots), { connected: 3, reconnecting: 2, disconnected: 2 });
});
