import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { rankDataImportProblem, type RankDataImportMode, type RankDataRow } from '@ts6/common';
import { PrismaClient } from '../generated/prisma/client.js';
import { freshDatabase } from '../routes/bot-routes.test-helpers.js';
import { exportRankData, planRankImport, rankImportPreview, readRankImport, writeRankImport } from './rank-data.js';

// Rank data as a file (#706): a real SQLite database, a stand-in for TeamSpeak's client database.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-rank-data-'));
const dbFile = path.join(dir, 'ts6webui.db');
freshDatabase(dbFile).close();
const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbFile}` }) });
after(async () => { await prisma.$disconnect(); fs.rmSync(dir, { recursive: true, force: true }); });

const vs = { serverConfigId: 1, sid: 1 };
const people = [{ cldbid: 1, cluid: 'anna=', name: 'Anna' }, { cldbid: 2, cluid: 'ben=', name: 'Ben' }, { cldbid: 3, cluid: 'cleo=', name: 'Cleo' }, { cldbid: 4, cluid: 'dora=', name: 'Dora' }];
let failWith = 0;
const ts: any = {
  // As measured: ids it does not know give 512, the others are answered all the same.
  executeRaw: async (_sid: number, cmd: string, ids: Array<Record<string, string>>) => {
    assert.ok(ids.length <= 150);
    const key = cmd === 'clientgetnamefromuid' ? 'cluid' : 'cldbid';
    const body = people.filter((p) => ids.some((i) => i[key] === String(p[key])));
    return { httpStatus: 200, status: failWith ? { code: failWith, message: 'refused' } : { code: body.length < ids.length ? 512 : 0, message: '' }, body, emptyResult: false };
  },
};
const row = (uid: string, hours: number, nickname = ''): RankDataRow => ({ uid, nickname, hours });
async function run(mode: RankDataImportMode, rows: RankDataRow[], tiers: any[] = []) {
  const plan = await readRankImport(prisma, ts, vs, { mode, fileName: 'ranks.csv', rows });
  return { preview: rankImportPreview(plan), moved: await writeRankImport(prisma, vs, plan, { mode, fileName: 'ranks.csv' }, { id: null, username: 'tester' }, tiers) };
}
const hoursOf = async () => Object.fromEntries((await prisma.rankMember.findMany({ orderBy: { cldbid: 'asc' } })).map((m) => [m.uid ?? `#${m.cldbid}`, Math.round(m.seconds / 36) / 100]));

test('export: a time without a unique ID gets it from TeamSpeak, one TeamSpeak does not know either is counted', async () => {
  await prisma.rankMember.createMany({ data: [
    { ...vs, cldbid: 1, uid: 'anna=', nickname: 'Anna', seconds: 36_000 }, { ...vs, cldbid: 2, uid: null, nickname: '', seconds: 7200 },
    { ...vs, cldbid: 99, uid: null, seconds: 60 }, { ...vs, sid: 2, cldbid: 1, uid: 'other-server=', seconds: 5 },
  ] });
  assert.deepEqual(await exportRankData(prisma, () => ts, 1, 1), { rows: [row('anna=', 10, 'Anna'), row('ben=', 2, 'Ben')], withoutUid: 1 });
});

test('replace: preview and result agree; unknown is left out, of a duplicate the highest time counts', async () => {
  const { preview, moved } = await run('replace', [row('anna=', 10), row('ben=', 5), row('ben=', 8), row('cleo=', 3), row('ghost=', 50, 'Ghost')], [{ hours: 5, groupId: 10 }]);
  assert.deepEqual(preview.counts, { new: 1, changed: 1, unchanged: 1, unknown: 1, duplicates: 1 });
  assert.deepEqual(preview.rows.map((r) => [r.uid, r.status, r.times, r.currentHours, r.afterHours]), [['ghost=', 'unknown', 1, null, null], ['ben=', 'changed', 2, 2, 8], ['cleo=', 'new', 1, null, 3], ['anna=', 'unchanged', 1, 10, 10]]);
  assert.deepEqual(await hoursOf(), { 'anna=': 10, 'ben=': 8, 'cleo=': 3, '#99': 0.02, 'other-server=': 0 });
  assert.deepEqual(moved, [2], 'only the client whose tier changes');
  assert.deepEqual((await prisma.rankAdjustment.findMany({ orderBy: { cldbid: 'asc' } })).map((a) => [a.cldbid, a.deltaSeconds / 3600, a.source, a.reason, a.username]), [[2, 6, 'file-import', 'replaced from ranks.csv', 'tester'], [3, 3, 'file-import', 'replaced from ranks.csv', 'tester']]);
  assert.deepEqual((await run('replace', [row('ben=', 1)], [{ hours: 5, groupId: 10 }])).moved, [2], 'also downwards');
});

test('add: on top of what is stored, a second time adds again; the count goes on in between', async () => {
  const plan = await readRankImport(prisma, ts, vs, { mode: 'add', fileName: '', rows: [row('ben=', 1.5)] });
  await prisma.rankMember.updateMany({ where: { ...vs, cldbid: 2 }, data: { seconds: { increment: 3600 } } });
  await writeRankImport(prisma, vs, plan, { mode: 'add', fileName: '' }, { id: null, username: 'tester' }, []);
  assert.equal((await hoursOf())['ben='], 3.5);
  await run('add', [row('ben=', 1)]);
  assert.equal((await hoursOf())['ben='], 4.5);
});

test('a database id that belonged to another identity starts from the file, without the old time', async () => {
  await prisma.rankMember.create({ data: { ...vs, cldbid: 4, uid: 'former=', nickname: 'Former', seconds: 360_000, streakDays: 9 } });
  const { preview } = await run('add', [row('dora=', 2)]);
  assert.deepEqual([preview.rows[0].status, preview.rows[0].afterHours], ['new', 2]);
  const dora = await prisma.rankMember.findFirstOrThrow({ where: { ...vs, cldbid: 4 } });
  assert.deepEqual([dora.uid, dora.nickname, dora.seconds, dora.streakDays], ['dora=', 'Dora', 7200, 0]);
});

test('what TeamSpeak refuses is an error, not a list of unknown clients', async () => {
  failWith = 2568;
  await assert.rejects(readRankImport(prisma, ts, vs, { mode: 'add', fileName: '', rows: [row('anna=', 1)] }), /refused/);
  failWith = 0;
});

test('a file as large as allowed goes through in one step', async () => {
  const many = Array.from({ length: 20_000 }, (_, i) => ({ cldbid: 1000 + i, uid: `u${i}=`, nickname: `N${i}` }));
  const rows = many.map((m, i) => row(m.uid, i / 10));
  for (const [mode, expected] of [['replace', 'new'], ['add', 'changed']] as const) {
    const plan = planRankImport(rows, mode, many, await prisma.rankMember.findMany({ where: vs }));
    assert.equal(plan[5].status, expected);
    await writeRankImport(prisma, vs, plan, { mode, fileName: 'big' }, { id: null, username: 'tester' }, []);
  }
  assert.equal((await hoursOf())['u10='], 2);
  assert.ok(rankImportPreview(planRankImport(rows, 'replace', [], [])).rows.length === 200);
});

test('a body that is no rank data is refused with the entry that is wrong', () => {
  const body = (over: object) => ({ mode: 'add', fileName: 'a', rows: [row('a=', 1)], ...over }) as any;
  assert.equal(rankDataImportProblem(body({})), null);
  for (const bad of [null, body({ mode: 'max' }), body({ rows: [] }), body({ rows: 'x' }), body({ fileName: 5 }), body({ rows: Array(20_001).fill(row('a=', 1)) })]) assert.ok(rankDataImportProblem(bad));
  for (const bad of [row('', 1), row('a=', -1), row('a=', NaN), { uid: 'a=', hours: 1 }, null]) assert.match(rankDataImportProblem(body({ rows: [row('a=', 1), bad] }))!, /entry 2/);
});
