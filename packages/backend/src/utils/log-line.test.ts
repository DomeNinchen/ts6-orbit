import { test } from 'node:test';
import assert from 'node:assert/strict';
import { logLine } from './log-line.js';

test('logLine: line breaks and escape sequences cannot start a line of their own', () => {
  assert.equal(logLine('[X] by admin\n[Auth] forged\r\n'), '[X] by admin?[Auth] forged??');
  assert.equal(logLine('a\u001b[31mb\u0000c\u007f'), 'a?[31mb?c?');
  assert.equal(logLine('Grüße / C:\\x.mmdb'), 'Grüße / C:\\x.mmdb');
});
