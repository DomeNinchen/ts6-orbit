import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { errorReason, memberErrorReason } from '../src/lib/ts-errors.ts';

const answer = (status: number, data: unknown) => ({ isAxiosError: true, message: `Request failed with status code ${status}`, response: { status, data } });
const t = ((key: string, options?: object) => (options ? `${key} ${JSON.stringify(options)}` : key)) as any;

test('the backend\'s own words are shown, with what it adds to them', () => {
  assert.equal(errorReason(answer(400, { error: 'name is required' }), t), 'name is required');
  assert.equal(errorReason(answer(400, { error: 'Invalid flow', details: ['node a', 'node b'] }), t), 'Invalid flow (node a; node b)');
});

test('a refusal by TeamSpeak names TeamSpeak\'s words, never just "TeamSpeak API Error"', () => {
  assert.equal(errorReason(answer(502, { error: 'TeamSpeak API Error', code: 1541, details: 'invalid parameter' }), t), 'errors.reason.tsRefused {"message":"invalid parameter","code":1541}');
  assert.equal(errorReason(answer(502, { error: 'TeamSpeak API Error', code: -1, details: 'connect ECONNREFUSED' }), t), 'pages.temporaryGroups.notes.unreachable {"detail":"connect ECONNREFUSED"}');
});

test('a missing right is named as the one to grant', () => {
  const right = (failedPermission: string) => errorReason(answer(502, { error: 'TeamSpeak API Error', code: 2568, details: 'x', failedPermission }), ((_k: string, o: any) => o.permission) as any);
  assert.equal(right('i_client_needed_kick_from_server_power'), 'i_client_kick_from_server_power');
  assert.equal(right('i_needed_modify_power_icon_id'), 'i_needed_modify_power_icon_id');
});

test('no usable answer: timeout, manager gone, proxy page and errors of the browser itself are told apart', () => {
  assert.equal(errorReason({ isAxiosError: true, code: 'ECONNABORTED', message: 'timeout of 15000ms exceeded' }, t), 'errors.reason.timeout');
  assert.equal(errorReason({ isAxiosError: true, code: 'ERR_NETWORK', message: 'Network Error' }, t), 'pages.permissions.why.error.network');
  assert.equal(errorReason(answer(502, '<html>'), t), 'pages.permissions.why.error.network');
  assert.equal(errorReason(answer(404, '<html>'), t), 'pages.files.errors.noReason {"status":404}');
  assert.equal(errorReason(answer(413, '<html>'), t), 'pages.files.errors.proxyTooLarge');
  assert.equal(errorReason(answer(500, { error: 'Internal server error' }), t), 'pages.files.errors.internal');
  assert.equal(errorReason(new Error('The file could not be read'), t), 'The file could not be read');
  assert.ok(errorReason(undefined, t));
});

test('2561 means something else for a group\'s members than for a permission', () => {
  assert.equal(memberErrorReason(answer(502, { error: 'TeamSpeak API Error', code: 2561 }), t), 'components.clientGroups.alreadyMember');
  assert.match(errorReason(answer(502, { error: 'TeamSpeak API Error', code: 2561 }), t), /^errors\.ts\.permAlreadySet/);
  assert.match(memberErrorReason(answer(502, { error: 'TeamSpeak API Error', code: 1541, details: 'x' }), t), /tsRefused/);
});

test('a reached stream limit names the limit and who is streaming, and counts whom the user may not know', () => {
  const names = ((key: string, o: any) => (key.endsWith('hiddenBots') ? `${o.count} hidden` : `${key} ${o.count}: ${o.names}`)) as any;
  const limit = (hidden: number, details?: string) => errorReason(answer(409, { error: 'x', code: 'VIDEO_STREAM_LIMIT', limit: { max: 2, hidden }, details }), names);
  assert.equal(limit(0, 'Bot A, Bot B'), 'errors.reason.videoStreamLimit 2: Bot A, Bot B');
  assert.equal(limit(1, 'Bot A'), 'errors.reason.videoStreamLimit 2: Bot A, 1 hidden');
  assert.equal(limit(2), 'errors.reason.videoStreamLimit 2: 2 hidden');
});

test('every reason has a text in English and German, with the placeholders it is given', () => {
  const source = readFileSync(new URL('../src/lib/ts-errors.ts', import.meta.url), 'utf8');
  const keys = [...source.matchAll(/'((?:errors|portal|pages|components)\.[\w.]+)'/g)].map((m) => m[1]);
  assert.ok(keys.length > 40, `only ${keys.length} keys found`);
  const placeholders = (text: string) => (text.match(/\{\{\w+\}\}/g) ?? []).sort().join();
  const [en, de] = ['en', 'de'].map((lang) => {
    const texts = JSON.parse(readFileSync(new URL(`../src/locales/${lang}/translation.json`, import.meta.url), 'utf8'));
    return (key: string) => key.split('.').reduce((node: any, part) => node?.[part], texts);
  });
  // A text with a count stands there once per plural form
  for (const key of keys.flatMap((k) => (en(`${k}_other`) ? [`${k}_one`, `${k}_other`] : [k]))) {
    assert.equal(typeof en(key), 'string', `en ${key}`);
    assert.equal(typeof de(key), 'string', `de ${key}`);
    assert.equal(placeholders(de(key)), placeholders(en(key)), key);
  }
});
