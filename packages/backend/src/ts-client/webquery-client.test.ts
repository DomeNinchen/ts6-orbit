import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tsApiErrorFrom } from './webquery-client.js';

test("an error keeps what TeamSpeak adds to it: the missing permission and the extra message", () => {
  // As answered by TS6 6.0.0-beta15 while its flood protection blocked the address
  const blocked = tsApiErrorFrom({ code: 3329, message: 'connection failed, you are banned', extra_message: 'you may retry in 529 seconds' });
  assert.equal(blocked.code, 3329);
  assert.equal(blocked.message, 'connection failed, you are banned - you may retry in 529 seconds');
  const right = tsApiErrorFrom({ code: 2568, message: 'insufficient client permissions', failed_permission: 'i_client_needed_ban_power' });
  assert.equal(right.message, 'insufficient client permissions');
  assert.equal(right.failedPermission, 'i_client_needed_ban_power');
});
