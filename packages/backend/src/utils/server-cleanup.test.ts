import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerCleanupItem, ServerCleanupResult } from '@ts6/common';
import { asCleared, runCleanup, type CleanupTarget } from './server-cleanup.js';
import { fakePrisma } from './snapshot-restore.test-helpers.js';
import type { ParsedSnapshot } from './ts-snapshot.js';

const plan = (): ServerCleanupResult => ({
  dryRun: true, serverName: 'S', hash: 'h', kept: [], references: [],
  items: ([
    { kind: 'channel', id: 1, parent: 0, name: 'top', action: 'delete' }, { kind: 'channel', id: 2, parent: 1, name: 'below', action: 'delete' },
    { kind: 'channel', id: 3, parent: 0, name: 'other', action: 'delete' }, { kind: 'channelGroup', id: 7, name: 'hosts', action: 'delete' },
    { kind: 'serverGroup', id: 8, name: 'default', action: 'clear', permissions: 2 },
  ] as const).map((i): ServerCleanupItem => ({ ...i, status: 'ready' })),
});

const cleaning = async (refuse: { command: string; code: number }) => {
  const sent: string[] = [];
  const execute = async (_sid: number, command: string, params: any) => {
    sent.push(`${command} ${params.cid ?? params.cgid ?? params.sgid}`);
    if (command === refuse.command) throw Object.assign(new Error('refused'), { code: refuse.code });
    return [];
  };
  const target: CleanupTarget = { client: { execute, executeJsonBody: execute }, prisma: fakePrisma(), configId: 1, sid: 1, live: async () => { throw new Error('not asked'); }, removeBot: async () => {} };
  const result = await runCleanup(target, plan());
  return { sent, stopped: result.stopped, status: result.items.map((i) => i.status) };
};

test('a channel goes with everything below it, and one refusal does not hold up the rest', async () => {
  const { sent, stopped, status } = await cleaning({ command: 'channelgroupdel', code: 2568 });
  assert.deepEqual(sent, ['channeldelete 1', 'channeldelete 3', 'channelgroupdel 7', 'servergrouppermlist 8']);
  assert.equal(stopped, undefined);
  assert.deepEqual(status, ['done', 'done', 'done', 'failed', 'done']);
});

test('nothing more is sent once TeamSpeak does not answer any more', async () => {
  const { sent, stopped, status } = await cleaning({ command: 'channeldelete', code: -1 });
  assert.deepEqual(sent, ['channeldelete 1']);
  assert.match(stopped!, /no answer/);
  assert.deepEqual(status, ['failed', 'failed', 'skipped', 'skipped', 'skipped']);
});

test('the preview of a deploy sees the server without what would be cleared', async () => {
  const object = () => ({ perms: new Map([['b_x', { value: 1 }]]) });
  const now = { channels: new Map([1, 2, 3, 4].map((id) => [id, object()])), channelGroups: new Map([[7, object()]]), serverGroups: new Map([[8, object()]]) } as unknown as ParsedSnapshot;
  const answer = async () => [{ cid: '1' }, { cid: '4' }];
  const { client, live } = asCleared(plan(), { execute: answer, executeJsonBody: answer }, async () => now);
  assert.deepEqual(await client.execute(1, 'channellist'), [{ cid: '4' }]);
  assert.deepEqual(await client.execute(1, 'clientlist'), [{ cid: '1' }, { cid: '4' }]);
  const cleared = await live();
  assert.deepEqual([[...cleared.channels.keys()], cleared.channelGroups.size, cleared.serverGroups.get(8)!.perms.size], [[4], 0, 0]);
});
