import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBans, toBan } from '@ts6/common';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { TsBanLookup, type TsBanQuery } from './ts-ip-ban.js';

/** Asks about clients of one virtual server that has these bans; the patterns run in the real worker. */
function check(bans: Array<Partial<Record<string, string>>>, clients: Array<Partial<TsBanQuery> | null>) {
  const rows = bans.map((ban, i) => ({ banid: String(i + 1), created: '0', duration: '0', ...ban }));
  const pool = { tryGetClient: () => ({ execute: async () => rows }) } as unknown as ConnectionPool;
  const queries = clients.map((c) => c && { configId: 1, virtualServerId: 1, serverName: 'Test', uid: 'someone=', nickname: 'Somebody', ip: '192.0.2.1', ...c });
  return new TsBanLookup(pool).check(queries);
}

const SLOW = '(a+)+b';
const SLOW_NAME = 'a'.repeat(40);

test('a ban covers a client the way TeamSpeak decides it', async () => {
  const bans = [
    { ip: '10\\.0\\.0\\..*' },
    { name: 'bad' },
    { uid: 'one=' },
    { uid: 'two=', name: 'Both.*' },
    { name: '(' },
    { name: 'Expired', created: '1000', duration: '60' },
    { name: 'Cloud', mytsid: 'x' },
  ];
  const { states, unchecked } = await check(bans, [
    { ip: '10.0.0.7' }, { ip: '110.0.0.7' },
    { nickname: 'BAD' }, { nickname: 'VeryBad' },
    { uid: 'one=' }, { uid: 'two=' }, { uid: 'two=', nickname: 'both of us' }, { nickname: 'both of us' },
    { nickname: '(' }, { nickname: 'Expired' }, { nickname: 'Cloud' }, null,
  ]);
  assert.deepEqual(states, [true, false, true, false, true, false, true, false, false, false, false, null]);
  assert.deepEqual(unchecked, []);
});

test('a pattern that takes too long is left out, the other bans still count and the backend goes on', async () => {
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 10);
  const { states, unchecked } = await check(
    [{ name: 'early' }, { name: SLOW }, { name: 'late' }],
    [{ nickname: SLOW_NAME }, { nickname: 'early' }, { nickname: 'late' }],
  );
  clearInterval(timer);
  assert.deepEqual(states, [null, true, true]);
  assert.deepEqual(unchecked, [{ banid: 2, serverName: 'Test' }]);
  assert.ok(ticks >= 5, `${ticks} ticks`);
});

test('many slow patterns do not add up', async () => {
  const { states, unchecked, untried } = await check(Array.from({ length: 200 }, () => ({ name: SLOW })), [{ nickname: SLOW_NAME }]);
  assert.deepEqual(states, [null]);
  // Five on a normal computer; on a very busy one the limit for the whole page can come first.
  assert.ok(unchecked.length > 0 && unchecked.length <= 5, `${unchecked.length} left out`);
  assert.equal(untried, 200 - unchecked.length);
});

test('a pattern that needs too much memory is left out like a slow one', async () => {
  const { states, unchecked, untried } = await check(
    [{ name: 'early' }, { name: '(|.){9999999}!' }, { name: 'late' }],
    [{ nickname: 'early' }, { nickname: 'Somebody' }, { nickname: 'late' }],
  );
  assert.deepEqual(states, [true, null, true]);
  assert.deepEqual(unchecked, [{ banid: 2, serverName: 'Test' }]);
  assert.equal(untried, 0);
});

test('a check ends at its time limit and when no further worker starts', async () => {
  const [byUid, ...rules] = [['uid', 'x='], ['name', 'one'], ['name', 'two']].map(([key, value], i) => toBan({ banid: String(i), created: '0', duration: '0', [key]: value }));
  const client = [{ uid: 'x=', nickname: 'one', lastIp: '' }];
  // This worker only says that it is up.
  const silent = (_job: unknown, onAnswer: (answer: { covered: number[] }) => void) => { setTimeout(() => onAnswer({ covered: [] })); return () => {}; };
  assert.deepEqual(await checkBans([byUid, ...rules], client, silent, Date.now() + 60).result, { matches: [[byUid]], unchecked: [], untried: rules });
  let started = 0;
  const once: typeof silent = (job, onAnswer) => {
    if (started++ > 0) throw new Error('no more threads');
    return silent(job, onAnswer);
  };
  assert.deepEqual(await checkBans([byUid, ...rules], client, once).result, { matches: [[byUid]], unchecked: [rules[0]], untried: [rules[1]], error: new Error('no more threads') });
});

test('a long list of clients is checked to its end', async () => {
  const clients = Array.from({ length: 2500 }, (_, i) => ({ nickname: `client ${i}` }));
  const { states } = await check([{ name: 'client 999' }, { name: 'client (1000|2499)' }], clients);
  assert.deepEqual(states.flatMap((banned, i) => (banned ? [i] : [])), [999, 1000, 2499]);
});
