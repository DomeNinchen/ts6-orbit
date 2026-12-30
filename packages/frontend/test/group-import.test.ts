import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TFunction } from 'i18next';
import { readGroupExport } from '../src/lib/group-import.ts';

const t = ((key: string, values?: object) => (values ? `${key} ${JSON.stringify(values)}` : key)) as unknown as TFunction;
const good = { name: 'Admins', type: 1, permissions: [{ permsid: 'i_client_poke_power', permvalue: 75, permnegated: 0, permskip: 0 }] };
const file = (groups: unknown, groupType: unknown = 'server') => JSON.stringify({ format: 'ts6manager-group-export', version: 1, groupType, groups });
const reason = (text: string, type?: 'server' | 'channel') => { try { readGroupExport(text, t, type); return 'read'; } catch (err) { return (err as Error).message.replace('pages.', ''); } };

test('readGroupExport: a file that is in order gives its groups', () => {
  const groups = [good, { name: 'No list' }, { name: 'Null', permissions: null }, { name: 'Empty', permissions: [] }];
  assert.deepEqual(readGroupExport(file(groups), t, 'server'), groups);
  assert.deepEqual(readGroupExport(file(groups, 'channel'), t, 'channel'), groups);
  // the comparison on the Permissions page takes both kinds
  for (const type of ['server', 'channel']) assert.deepEqual(readGroupExport(file(groups, type), t), groups);
});

test('readGroupExport: anything wrong refuses the whole file and says what it is', () => {
  assert.equal(reason('{"format"', 'server'), 'serverGroups.invalidJson');
  for (const text of ['null', '5', '[]', '{}', '{"format":"ts6manager-group-export"}', file({}), file(null)]) assert.equal(reason(text, 'channel'), 'channelGroups.notValidGroupExport', text);
  assert.equal(reason(file([good], 'channel'), 'server'), 'serverGroups.wrongExportTypeChannel');
  assert.equal(reason(file([good], 'server'), 'channel'), 'channelGroups.wrongExportTypeServer');
  assert.equal(reason(file([good], 7), 'server'), 'serverGroups.notValidServerExport');
  assert.equal(reason(file([good], 7), 'channel'), 'channelGroups.notValidChannelExport');
  assert.equal(reason(file([]), 'server'), 'serverGroups.emptyExportFile');
  for (const entry of [null, 5, 'Admins', [], {}, { name: '' }, { name: '  ' }, { name: 7 }, { name: null }]) assert.equal(reason(file([good, entry]), 'server'), 'serverGroups.importGroupWithoutName {"number":2}', JSON.stringify(entry));
  for (const permissions of [5, 'x', {}, true]) assert.equal(reason(file([{ name: 'Odd', permissions }, null], 'channel'), 'channel'), 'channelGroups.importPermissionsNoList {"name":"Odd"}', JSON.stringify(permissions));
});
