import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TELEGRAM_LINK_CODE_LENGTH, TELEGRAM_LINK_CODE_TTL_MS } from '@ts6/common';
import { LINK_CODES_PER_USER, LINK_TRIES_PER_TELEGRAM_USER, TelegramLinkCodes } from './link-codes.js';
import { isPlausibleToken, normalizeApiBaseUrl } from './settings.js';

test('a right code links once, and only within its time', () => {
  const codes = new TelegramLinkCodes();
  const t0 = 1_000_000;
  const a = codes.issue(7, t0)!;
  assert.equal(a.code.length, TELEGRAM_LINK_CODE_LENGTH);
  assert.match(a.code, /^[A-Za-z0-9_-]+$/, 'fits a t.me ?start= parameter');
  assert.equal(codes.consume(a.code.toLowerCase(), 'tg1', t0 + 1000), 7, 'case does not matter');
  assert.equal(codes.consume(a.code, 'tg1', t0 + 2000), null, 'used up');

  const b = codes.issue(8, t0)!;
  assert.equal(codes.consume(b.code, 'tg2', t0 + TELEGRAM_LINK_CODE_TTL_MS), null, 'expired');
});

test('a wrong code links nobody, and a new code replaces the old one', () => {
  const codes = new TelegramLinkCodes();
  const first = codes.issue(1, 0)!;
  const second = codes.issue(1, 1)!;
  assert.equal(codes.consume('WRONGCOD', 'tg', 2), null);
  assert.equal(codes.consume(first.code, 'tg', 3), null, 'replaced');
  assert.equal(codes.consume(second.code, 'tg', 4), 1);
});

test('too many wrong codes from one Telegram account stop even a right one', () => {
  const codes = new TelegramLinkCodes();
  const good = codes.issue(5, 0)!;
  for (let i = 0; i < LINK_TRIES_PER_TELEGRAM_USER; i++) assert.equal(codes.consume(`BAD${i}XXXX`, 'attacker', i), null);
  assert.equal(codes.consume(good.code, 'attacker', 10), 'limited');
  assert.equal(codes.consume(good.code, 'someone-else', 11), 5, 'another account is not limited');
});

test('a user can make only a few codes per window; revoke drops the open one', () => {
  const codes = new TelegramLinkCodes();
  let last = null;
  for (let i = 0; i < LINK_CODES_PER_USER; i++) last = codes.issue(3, i);
  assert.equal(codes.issue(3, 100), null);
  codes.revoke(3);
  assert.equal(codes.consume(last!.code, 'tg', 101), null);
});

test('api address and token checks', () => {
  assert.equal(normalizeApiBaseUrl(''), 'https://api.telegram.org');
  assert.equal(normalizeApiBaseUrl('http://127.0.0.1:8081/'), 'http://127.0.0.1:8081');
  assert.equal(normalizeApiBaseUrl('https://x//bot//'), 'https://x//bot');
  const t0 = performance.now();
  assert.equal(normalizeApiBaseUrl(`https://x/${'/'.repeat(200_000)}y`)?.length, 200_011);
  assert.ok(performance.now() - t0 < 1000);
  assert.equal(normalizeApiBaseUrl('ftp://x'), null);
  assert.equal(normalizeApiBaseUrl('https://user:pw@x'), null);
  assert.equal(normalizeApiBaseUrl('https://x/?a=1'), null);
  assert.equal(isPlausibleToken('123456789:TEST_ONLY_not_a_real_bot_token_000'), true);
  assert.equal(isPlausibleToken('not a token'), false);
});
