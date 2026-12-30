import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFileName, checkRepositoryPath } from '@ts6/common';

// Every name here was sent to a real 6.0.0-beta15 server as `ftcreatedir`
// (2026-12-11): the first list answered 2054, the second created the folder.
const REFUSED = ['con', 'CON.txt', 'nul.tar.gz', 'Nul', 'COM1', 'COM0', 'com9.x', 'LPT1.log', 'lpt9', 'COM1.txt.bak',
  'COM¹', 'CONIN$', 'CONOUT$', 'CON .txt', 'COM1 ', 'a ', 'a.', 'x.y.', 'b15 t ', 'b15:x', 'b15*', 'b15"', 'b15<', 'b15>', 'b15|', 'b15?', 'b15ä:'];
const ACCEPTED = ['CONSOLE', 'AUX_', 'x.CON', 'a..b', '.hidden', 'a b', 'b15#%&', 'b15;=+', 'Größe-äöü-ß.txt'];

test('names TS6 beta15 refuses are caught before they reach the server', () => {
  for (const name of REFUSED) assert.equal(checkFileName(name), 'windows-name', name);
});

test('names TS6 beta15 accepts pass', () => {
  for (const name of ACCEPTED) assert.equal(checkFileName(name), null, name);
});

test('existing paths are not held to the new-name rule', () => {
  assert.equal(checkRepositoryPath('/old:name/CON.txt'), null);
});

test('a device name counts with spaces behind it, and only as the whole first part', () => {
  for (const name of ['con  .txt', 'CoN .a.b', 'conout$ .x']) assert.equal(checkFileName(name), 'windows-name', name);
  for (const name of [' con.txt', 'con x.txt', 'com10.txt', 'conx .txt']) assert.equal(checkFileName(name), null, name);
});
