import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AppError, TSApiError, errorHandler } from './error-handler.js';

function answerTo(err: Error) {
  const sent: { status?: number; body?: any } = {};
  const res = { headersSent: false, status(code: number) { sent.status = code; return res; }, json(body: unknown) { sent.body = body; return res; } };
  errorHandler(err, {} as any, res as any, () => assert.fail('next was called'));
  return sent;
}

test('a database entry that is gone or taken is named as such', () => {
  assert.deepEqual(answerTo(Object.assign(new Error('Invalid `prisma.widget.update()`'), { code: 'P2025' })), { status: 404, body: { error: 'This entry no longer exists', details: undefined, code: 'ENTRY_GONE' } });
  assert.equal(answerTo(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })).body.code, 'ENTRY_EXISTS');
});

test('an operating system error names its reason, but not the path', () => {
  let thrown: any;
  try { fs.readFileSync('/no-such-folder-here/secret.txt'); } catch (err) { thrown = err; }
  const { status, body } = answerTo(thrown);
  assert.equal(status, 500);
  assert.equal(body.code, 'SYSTEM_ERROR');
  assert.equal(body.details, 'ENOENT: no such file or directory');
  assert.ok(!JSON.stringify(body).includes('secret'));
});

test('everything else stays as it was', () => {
  assert.deepEqual(answerTo(new Error('a detail only the log may have')), { status: 500, body: { error: 'Internal server error' } });
  assert.equal(answerTo(new AppError(409, 'Bot is already running')).body.error, 'Bot is already running');
  assert.equal(answerTo(new TSApiError(1541, 'invalid parameter')).body.code, 1541);
});
