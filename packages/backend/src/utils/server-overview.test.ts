import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readServerOverview, type OverviewSources } from './server-overview.js';
import { TSApiError } from '../middleware/error-handler.js';

const vs = (id: string, status = 'online') => ({ virtualserver_id: id, virtualserver_name: `VS ${id}`, virtualserver_status: status, virtualserver_port: `998${id}` });
const info = { virtualserver_clientsonline: '7', virtualserver_queryclientsonline: '3', virtualserver_maxclients: '32', virtualserver_channelsonline: '12', virtualserver_uptime: '60', virtualserver_version: '6.0.0' };

/** A connection answering with `answer`; every command it gets ends up in `asked`. */
function source(answer: (sid: number, command: string) => unknown, filters: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const from = {
    prisma: { appSetting: { findUnique: async ({ where }: any) => (filters[where.key] ? { value: JSON.stringify(filters[where.key]) } : null) } },
    pool: { getClient: () => ({ execute: async (sid: number, command: string) => { asked.push(`${sid} ${command}`); return answer(sid, command); } }) },
    sampler: { ensureSampling: () => {}, getLatest: async () => ({ timestamp: 0, incoming: 0, outgoing: 0, ping: 5 }) },
    ownBotUids: () => new Set<string>(),
  } as unknown as OverviewSources;
  return { from, asked };
}

test('figures of a running virtual server, one command each; a stopped one is not asked', async () => {
  const { from, asked } = source((_sid, command) => (command === 'serverlist' ? [vs('1'), vs('2', 'offline')] : [info]));
  assert.deepEqual(await readServerOverview(from, 1), [
    { sid: 1, name: 'VS 1', port: 9981, state: 'online', stats: { onlineUsers: 4, maxClients: 32, channelCount: 12, uptime: 60, ping: 5, version: '6.0.0' } },
    { sid: 2, name: 'VS 2', port: 9982, state: 'stopped', stats: null },
  ]);
  assert.deepEqual(asked, ['0 serverlist', '1 serverinfo']);
});

test("the admin's online filter counts from the client list", async () => {
  const clients = [{ client_type: '0', client_servergroups: '7' }, { client_type: '0', client_servergroups: '10' }, { client_type: '1', client_servergroups: '2' }];
  const { from } = source((_sid, command) => (command === 'serverlist' ? [vs('1')] : command === 'clientlist' ? clients : [info]),
    { 'online_count_filter:1:1:dashboard': { excludedGroups: [10], excludeMusicBots: false } });
  assert.equal((await readServerOverview(from, 1))[0].stats?.onlineUsers, 1);
});

test('a refusal concerns one virtual server, no answer the whole connection', async () => {
  const failing = (code: number) => source((sid, command) => {
    if (command === 'serverlist') return [vs('1'), vs('2')];
    if (sid === 2) throw new TSApiError(code, 'no');
    return [info];
  }).from;
  const refused = await readServerOverview(failing(2568), 1);
  assert.deepEqual(refused.map((s) => s.state), ['online', 'unknown']);
  assert.deepEqual([refused[1].failure?.code, refused[1].failure?.details], [2568, 'no']);
  await assert.rejects(readServerOverview(failing(-1), 1), { code: -1 });
});

test('a server that hangs is given up after the time limit and not asked again meanwhile', async () => {
  let release = (_: unknown) => {};
  const { from, asked } = source(() => new Promise((resolve) => { release = resolve; }));
  await assert.rejects(readServerOverview(from, 1, 10), { code: -1 });
  await assert.rejects(readServerOverview(from, 1, 10), { code: -1 });
  assert.deepEqual(asked, ['0 serverlist']);
  // Once the old read is over the next one asks afresh.
  release([]);
  await new Promise((resolve) => setImmediate(resolve));
  const next = readServerOverview(from, 1, 1000);
  await new Promise((resolve) => setImmediate(resolve));
  release([]);
  assert.deepEqual(await next, []);
  assert.equal(asked.length, 2);
});
