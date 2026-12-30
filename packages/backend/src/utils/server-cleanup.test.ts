import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerCleanupItem, ServerCleanupResult } from '@ts6/common';
import { asCleared, cleanUp, planCleanup, runCleanup, type CleanupTarget } from './server-cleanup.js';
import { AppError } from '../middleware/error-handler.js';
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

test('what somebody else deleted meanwhile is gone too, and is no failure', async () => {
  assert.deepEqual((await cleaning({ command: 'channelgroupdel', code: 2560 })).status, ['done', 'done', 'done', 'done', 'done']);
  assert.deepEqual((await cleaning({ command: 'channeldelete', code: 768 })).status, ['done', 'done', 'done', 'done', 'done']);
});

/** A virtual server with a default channel, two channels below each other and two groups; `more` adds to what it answers. */
const standing = () => {
  const channels = [{ cid: '1', pid: '0', channel_name: 'Lobby', channel_flag_default: '1' }, { cid: '2', pid: '0', channel_name: 'Area' }];
  const answers: Record<string, any> = {
    serverinfo: [{ virtualserver_name: 'My  server', virtualserver_default_server_group: '8', virtualserver_port: '9987', virtualserver_unique_identifier: 'u' }],
    channellist: channels, servergrouplist: [{ sgid: '8', name: 'Guest', type: '1' }, { sgid: '9', name: 'Tools', type: '1' }], channelgrouplist: [], whoami: [{ client_database_id: '1' }],
  };
  const perms = new Map<string, unknown>([['b_x', { value: 1 }]]);
  const now = { serverGroups: new Map([[8, { perms }]]), channelGroups: new Map(), channels: new Map(), serverGroupMembers: new Map([[9, [5]]]) } as unknown as ParsedSnapshot;
  const sent: string[] = [];
  const execute = async (_sid: number, command: string, params: any) => {
    if (/del/.test(command)) sent.push(`${command} ${params.cid ?? params.sgid}`);
    if (answers[command] instanceof Error) throw answers[command];
    return answers[command] ?? [];
  };
  const target: CleanupTarget = { client: { execute, executeJsonBody: execute }, prisma: fakePrisma(), configId: 1, sid: 1, live: async () => now, removeBot: async () => {} };
  return { target, answers, channels, perms, sent };
};

test('nothing is deleted when the server is another one after the backup, and nothing without a backup', async () => {
  const { target, channels, perms, sent } = standing();
  const scopes = ['channels', 'permissions'] as const;
  const { hash } = await planCleanup(target, [...scopes]);
  const run = (backup: () => Promise<string>) => cleanUp(target, [...scopes], { hash, confirmName: 'My server' }, backup);
  await assert.rejects(run(async () => { channels.push({ cid: '3', pid: '2', channel_name: 'New' }); return 'b'; }), { code: 'CLEANUP_CHANGED' });
  channels.pop();
  await assert.rejects(run(async () => { perms.set('b_y', { value: 1 }); return 'b'; }), { code: 'CLEANUP_CHANGED' }, 'nor when more permissions would go than were listed');
  perms.delete('b_y');
  await assert.rejects(run(async () => { throw new AppError(507, 'Not enough space', '1 MB free'); }), { code: 'CLEANUP_BACKUP_FAILED', details: 'Not enough space: 1 MB free' });
  await assert.rejects(cleanUp(target, [...scopes], { hash, confirmName: 'Another' }, async () => assert.fail('no backup for a wrong name')), { code: 'CONFIRM_NAME' });
  assert.deepEqual(sent, []);
  const { backup, items } = await run(async () => { channels[1].channel_name = 'Area 12:01'; return 'b'; });
  assert.deepEqual([backup, sent[0], items.map((i) => `${i.action} ${i.name}`)], ['b', 'channeldelete 2', ['delete Area 12:01', 'clear Guest']], 'a flow may rename a channel meanwhile');
});

test('the group of a user with an API key or a query login stays, connected or not', async () => {
  const { target, answers } = standing();
  const groups = async () => { const { items, kept, loginsUnknown } = await planCleanup(target, ['serverGroups']); return [items.map((i) => i.name), kept.map((k) => `${k.name} ${k.reason}`), loginsUnknown]; };
  assert.deepEqual(await groups(), [['Tools'], ['Guest default'], undefined]);
  for (const command of ['apikeylist', 'queryloginlist']) {
    answers[command] = [{ cldbid: '5' }];
    assert.deepEqual(await groups(), [[], ['Guest default', 'Tools query-login'], undefined], command);
    delete answers[command];
  }
  answers.apikeylist = Object.assign(new Error('insufficient client permissions'), { code: 2568 });
  assert.deepEqual(await groups(), [['Tools'], ['Guest default'], true], 'a list that cannot be read is said');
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
