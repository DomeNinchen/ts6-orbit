import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { parseUserSetting } from '@ts6/common';
import { errorHandler } from '../middleware/error-handler.js';
import { dashboardRoutes } from './dashboard.routes.js';

// The "Online by group" dashboard tile (#527 point 7): the members of the picked groups, who counts
// (the dashboard's online filter), the limit and "+N", the channel, and the stored per-user choice.

const BOT_UID = 'BOT=';
let filter: { excludedGroups: number[]; excludeMusicBots: boolean } | null = null;
const calls: string[] = [];
let clientlistFlags: string[] = [];
const ts = {
  execute: async (_sid: number, command: string, params: Record<string, string> = {}) => {
    calls.push(command);
    if (command === 'clientlist') {
      clientlistFlags = Object.keys(params);
      return [
        { clid: '1', cid: '10', client_type: '0', client_nickname: 'zoe', client_servergroups: '6,9', client_unique_identifier: 'Z=' },
        { clid: '2', cid: '11', client_type: '0', client_nickname: 'Anna', client_servergroups: '6', client_unique_identifier: 'A=',
          client_away: '1', client_away_message: 'Lunch', client_input_muted: '1', client_output_muted: '1', client_idle_time: '420000' },
        { clid: '3', cid: '10', client_type: '0', client_nickname: 'bert', client_servergroups: '16', client_unique_identifier: 'B=' },
        { clid: '4', cid: '10', client_type: '0', client_nickname: 'Carl', client_servergroups: '6', client_unique_identifier: 'C=' },
        { clid: '5', cid: '1', client_type: '1', client_nickname: 'serveradmin', client_servergroups: '6', client_unique_identifier: 'serveradmin' },
        { clid: '6', cid: '11', client_type: '0', client_nickname: 'Musicbot', client_servergroups: '6', client_unique_identifier: BOT_UID },
      ];
    }
    if (command === 'channellist') return [{ cid: '10', channel_name: 'Lobby' }, { cid: '11', channel_name: 'Gaming' }];
    return [];
  },
};

async function withServer(run: (get: (q: string) => Promise<{ status: number; body: any }>) => Promise<void>) {
  const app = express();
  app.locals.prisma = { appSetting: { findUnique: async () => (filter ? { value: JSON.stringify(filter) } : null) } };
  app.locals.connectionPool = { getClient: () => ts };
  app.locals.voiceBotManager = { ownIdentityUids: () => new Set([BOT_UID]) };
  app.use('/api/servers/:configId/vs/:sid/dashboard', dashboardRoutes);
  app.use(errorHandler);
  const server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/servers/1/vs/1/dashboard/online-groups`;
  try {
    await run(async (q) => { const res = await fetch(base + q); return { status: res.status, body: await res.json() }; });
  } finally { server.close(); }
}

test('lists the picked groups\' online members by nickname, with channel, limit and total', async () => {
  await withServer(async (get) => {
    filter = null;
    calls.length = 0;
    const { status, body } = await get('?groups=6:2,16:5,99:5');
    assert.equal(status, 200);
    // Group 6: Anna, Carl, zoe and the music bot (counted: the filter does not leave bots out); never the query login.
    assert.deepEqual(body[0], {
      sgid: 6, total: 4,
      members: [
        { clid: 2, nickname: 'Anna', cid: 11, channel: 'Gaming', away: true, awayMessage: 'Lunch', inputMuted: true, outputMuted: true, idleMs: 420000 },
        { clid: 4, nickname: 'Carl', cid: 10, channel: 'Lobby', away: false, awayMessage: '', inputMuted: false, outputMuted: false, idleMs: 0 },
      ],
    });
    // TeamSpeak leaves the status fields out of a clientlist without these flags (#592).
    for (const flag of ['-away', '-voice', '-times']) assert.ok(clientlistFlags.includes(flag), flag);
    // A client in two picked groups shows under each; a group nobody online is in is empty, not missing.
    assert.deepEqual(body[1].members.map((m: any) => m.nickname), ['bert']);
    assert.deepEqual(body[2], { sgid: 99, total: 0, members: [] });
    assert.deepEqual(calls.sort(), ['channellist', 'clientlist'], 'one list of each, whatever the number of groups');
  });
});

test('own music bots follow the dashboard online filter; the filter\'s excluded groups do not hide a picked group', async () => {
  await withServer(async (get) => {
    filter = { excludedGroups: [6], excludeMusicBots: true };
    const { body } = await get('?groups=6:10');
    assert.deepEqual(body[0].members.map((m: any) => m.nickname), ['Anna', 'Carl', 'zoe']);
    assert.equal(body[0].total, 3);
    filter = null;
  });
});

test('a malformed choice is refused; no groups is an empty list without asking TeamSpeak', async () => {
  await withServer(async (get) => {
    for (const q of ['?groups=6', '?groups=6:0', '?groups=6:51', '?groups=0:5', '?groups=x:5', `?groups=${Array.from({ length: 21 }, (_, i) => `${i + 1}:5`).join(',')}`]) {
      assert.equal((await get(q)).status, 400, q);
    }
    calls.length = 0;
    assert.deepEqual((await get('')).body, []);
    assert.equal(calls.length, 0);
  });
});

test('the stored choice: per virtual server, unique groups, limits 1-50', () => {
  const ok = { '1:1': [{ sgid: 6, limit: 5 }, { sgid: 16, limit: 50, extra: true }], '2:3': [] };
  assert.deepEqual(parseUserSetting('onlineGroups', ok), { '1:1': [{ sgid: 6, limit: 5 }, { sgid: 16, limit: 50 }], '2:3': [] });
  for (const bad of [
    [], null, { '1': [] }, { '0:1': [] }, { '1:1': [{ sgid: 6, limit: 0 }] }, { '1:1': [{ sgid: 6, limit: 51 }] },
    { '1:1': [{ sgid: 6, limit: 5 }, { sgid: 6, limit: 3 }] }, { '1:1': [{ sgid: -1, limit: 5 }] },
    { '1:1': Array.from({ length: 21 }, (_, i) => ({ sgid: i + 1, limit: 5 })) },
  ]) assert.equal(parseUserSetting('onlineGroups', bad), null, JSON.stringify(bad));
});
