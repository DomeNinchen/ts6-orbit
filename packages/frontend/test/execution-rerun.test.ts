import assert from 'node:assert/strict';
import { test } from 'node:test';
import { uncheckedClid } from '../src/lib/execution-rerun.ts';

test('uncheckedClid: only a person named by nothing but a client ID', () => {
  assert.equal(uncheckedClid('{"clid":"7","ctid":"2"}'), '7');
  assert.equal(uncheckedClid('{"clid":"7","client_unique_identifier":"abc"}'), null);
  assert.equal(uncheckedClid('{"clid":"7","client_database_id":"12"}'), null);
  // The one who did it counts too, e.g. an admin who moved somebody.
  assert.equal(uncheckedClid('{"clid":"7","client_database_id":"12","invokerid":"3"}'), '3');
  assert.equal(uncheckedClid('{"invokerid":"3","invokeruid":"abc"}'), null);
  // 0 is TeamSpeak's own "nobody"; a webhook or a timer names no person at all.
  assert.equal(uncheckedClid('{"invokerid":"0"}'), null);
  assert.equal(uncheckedClid(null), null);
  assert.equal(uncheckedClid('no json'), null);
});
