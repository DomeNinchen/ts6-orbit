import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encrypt, decrypt } from './crypto.js';
import { captureConsole, cleanText, recentErrors, rememberSecret } from './recent-errors.js';

// All values are obviously fake: a real-looking token would set off GitHub's secret scanning.
const HOST = '10.20.30.40';
const clean = (text: string) => cleanText(text, HOST);

test('a credential the process has stored or read never appears, whatever surrounds it', () => {
  decrypt(encrypt('TEST pass/word+1'));
  decrypt('TEST-legacy-plain'); // stored before encryption existed
  rememberSecret('TEST-env');
  rememberSecret('TEST-env-longer');
  assert.equal(clean('login TEST pass/word+1 failed, TEST-legacy-plain, TEST-env-longer.'), 'login *** failed, ***, ***.');
});

test('credentials are recognised by their shape as well', () => {
  const cases: [string, string][] = [
    ['GET https://user:TESTpw@example.org/x failed', 'GET https://***@example.org/x failed'],
    ['GET https://example.org/x?key=TESTvalue&b=1 failed', 'GET https://example.org/x?*** failed'],
    ['Authorization: Bearer TESTvalue', 'Authorization: *** ***'],
    ['{"password":"TESTvalue","n":1}', '{"password":"***","n":1}'],
    ['serveredit virtualserver_password=TESTvalue sid=1', 'serveredit virtualserver_password=*** sid=1'],
    ['bot123456789:TEST_ONLY_not_a_real_bot_token/getMe', 'bot123456789:TEST_ONLY_not_a_real_bot_token/getMe'.replace(/\d.*token/, '***')],
    ['uid TESTONLYTESTONLYTESTONLYTES= is gone', 'uid *** is gone'],
  ];
  for (const [text, expected] of cases) assert.equal(clean(text), expected);
});

test('foreign IP addresses are masked, the own server, versions and times are not', () => {
  assert.equal(clean(`connect ECONNREFUSED 203.0.113.7:10080 and ${HOST}:10080, 127.0.0.1`), `connect ECONNREFUSED [IP]:10080 and ${HOST}:10080, 127.0.0.1`);
  assert.equal(clean('from 2001:db8::1: refused, [2001:db8::2]:443, ::ffff:203.0.113.7, ::1'), 'from [IP]: refused, [[IP]]:443, [IP], ::1');
  assert.equal(clean('at 12:34:56, TeamSpeak 6.0.0, config 3:1:12, /app/packages/backend/data/ts6webui.db'), 'at 12:34:56, TeamSpeak 6.0.0, config 3:1:12, /app/packages/backend/data/ts6webui.db');
});

test('a line cut at 300 characters is cut after masking', () => {
  rememberSecret('TEST-secret-at-the-end');
  const out = clean('x'.repeat(290) + 'TEST-secret-at-the-end');
  assert.equal(out, 'x'.repeat(290) + '***');
});

test('warnings and errors are kept, newest first, repeated ones counted, at most 20 reported', (t) => {
  const before = { warn: console.warn, error: console.error };
  t.after(() => Object.assign(console, before));
  const printed: unknown[][] = [];
  console.warn = console.error = (...args: unknown[]) => { printed.push(args); };
  captureConsole();
  console.log('not kept');
  console.warn('first %s', 'one');
  console.error('failed:', new Error('the reason'));
  console.warn('first %s', 'one');
  const [a, b, ...rest] = recentErrors(HOST);
  assert.deepEqual([a.level, a.text, a.count], ['warn', 'first one', 2]);
  assert.deepEqual([b.level, b.text, b.count, rest.length], ['error', 'failed: the reason', 1, 0]);
  assert.equal(printed.length, 3, 'still printed to the log');
  for (let i = 0; i < 60; i++) console.warn(`line ${i}`);
  const all = recentErrors(HOST);
  assert.deepEqual([all.length, all[0].text, all[19].text], [20, 'line 59', 'line 40']);
});
