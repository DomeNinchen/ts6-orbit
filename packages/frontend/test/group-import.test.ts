import { test } from 'node:test';
import assert from 'node:assert/strict';
import { brokenGroup } from '../src/lib/group-import.ts';

test('brokenGroup: names the first group of a file that cannot be created', () => {
  const good = { name: 'Admins', type: 1, permissions: [{ permsid: 'i_client_poke_power', permvalue: 75 }] };
  assert.equal(brokenGroup([good, { name: 'No list' }, { name: 'Null', permissions: null }, { name: 'Empty', permissions: [] }]), null);
  for (const entry of [null, 5, 'Admins', [], {}, { name: '' }, { name: '  ' }, { name: 7 }, { name: null }]) assert.deepEqual(brokenGroup([good, entry]), { number: 2 }, JSON.stringify(entry));
  for (const permissions of [5, 'x', {}, true]) assert.deepEqual(brokenGroup([{ name: 'Odd', permissions }, null]), { number: 1, name: 'Odd' }, JSON.stringify(permissions));
});
