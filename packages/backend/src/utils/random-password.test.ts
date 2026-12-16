import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomPassword, RANDOM_PASSWORD_CHARS } from '@ts6/common';

test('randomPassword: requested length, only characters of the alphabet', () => {
  for (const length of [1, 10, 64]) {
    const pw = randomPassword(length);
    assert.equal(pw.length, length);
    for (const ch of pw) assert.ok(RANDOM_PASSWORD_CHARS.includes(ch), `unexpected character ${ch}`);
  }
  assert.equal(randomPassword().length, 10);
});

test('randomPassword: never touches Math.random', () => {
  const spy = mock.method(Math, 'random', () => { throw new Error('Math.random used'); });
  try {
    assert.equal(randomPassword(32).length, 32);
    assert.equal(spy.mock.callCount(), 0);
  } finally {
    spy.mock.restore();
  }
});

test('randomPassword: values in the biased tail are drawn again, not folded by modulo', () => {
  const n = RANDOM_PASSWORD_CHARS.length;
  const limit = 2 ** 32 - (2 ** 32 % n);
  const values = [limit, 2 ** 32 - 1, 5]; // two rejects, then index 5
  const spy = mock.method(globalThis.crypto, 'getRandomValues', (arr: Uint32Array) => { arr[0] = values.shift()!; return arr; });
  try {
    assert.equal(randomPassword(1), RANDOM_PASSWORD_CHARS[5]);
    assert.equal(spy.mock.callCount(), 3);
  } finally {
    spy.mock.restore();
  }
});

test('randomPassword: every character is used, none heavily over-represented', () => {
  const counts = new Map<string, number>();
  for (const ch of randomPassword(57_000)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  assert.equal(counts.size, RANDOM_PASSWORD_CHARS.length);
  // Expected 1000 each; 1200 is more than six standard deviations away.
  for (const [ch, c] of counts) assert.ok(c > 800 && c < 1200, `${ch} drawn ${c} times`);
});
