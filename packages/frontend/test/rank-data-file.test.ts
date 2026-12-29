import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRankData, rankDataCsv, rankDataJson, RankFileError } from '../src/lib/rank-data-file.ts';

const rows = [
  { uid: '+a/b=', nickname: '=HYPERLINK("x")', hours: 12.5 },
  { uid: 'zz=', nickname: 'Jörg; "der" Große,\nneu', hours: 0 },
  { uid: 'y=', nickname: "'Apo", hours: 1234.0625 },
];
const text = (bytes: Uint8Array) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
const problem = (content: string) => {
  try { parseRankData(content); } catch (err) { if (err instanceof RankFileError) return [err.problem, err.line]; throw err; }
  return null;
};

test('every format comes back as it went out', () => {
  assert.deepEqual(parseRankData(text(rankDataJson(rows))), rows);
  for (const d of [',', ';', '\t'] as const) assert.deepEqual(parseRankData(text(rankDataCsv(rows, d))), rows, JSON.stringify(d));
});

test('a semicolon file has decimal commas, and nothing a spreadsheet would run', () => {
  const lines = text(rankDataCsv(rows, ';')).split('\r\n');
  assert.equal(lines[0], '\uFEFFuid;nickname;hours');
  assert.equal(lines[1], `'+a/b=;"'=HYPERLINK(""x"")";12,5`);
});

test('columns in any order, without nicknames, with empty lines', () => {
  assert.deepEqual(parseRankData('Hours,UID\n3,a=\n\n4.5,b=\n'), [{ uid: 'a=', nickname: '', hours: 3 }, { uid: 'b=', nickname: '', hours: 4.5 }]);
});

test('what cannot be read says why and where', () => {
  assert.deepEqual(problem('uid;hours\na=;1\nb=;1.234,5\n'), ['row', 3]);
  assert.deepEqual(problem('uid,nickname,hours\na=,"two\nlines",1\n,x,2\n'), ['row', 4]);
  assert.deepEqual(problem('uid,hours\na=,-1'), ['row', 2]);
  assert.deepEqual(problem('uid,hours\na=,'), ['row', 2]);
  assert.deepEqual(problem('name,time\na,1'), ['columns', 0]);
  assert.deepEqual(problem(''), ['columns', 0]);
  assert.deepEqual(problem('uid,hours\n'), ['empty', 0]);
  assert.deepEqual(problem('{"format":"other","rows":[]}'), ['unknown', 0]);
  assert.deepEqual(problem('{broken'), ['unknown', 0]);
  assert.deepEqual(problem('{"format":"ts6-rank-data","version":2,"rows":[]}'), ['version', 0]);
  assert.deepEqual(problem('{"format":"ts6-rank-data","version":1,"rows":[{"uid":"a="}]}'), ['row', 1]);
  assert.deepEqual(problem(`uid,hours\n${'a=,1\n'.repeat(20_001)}`), ['tooMany', 0]);
});
