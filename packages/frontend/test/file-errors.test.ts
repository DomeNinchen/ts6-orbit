import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileErrorMessage, sshProblem } from '../src/lib/file-errors.ts';

const refused = (error: string) => ({ response: { status: 400, data: { error } } });
const t = ((key: string) => key) as any;

// The first words of the two refusals in packages/backend/src/utils/ssh-query.ts
const missing = refused('SSH credentials are not configured for this server. File and icon access needs SSH, ...');
const unreachable = refused('Could not connect to the TeamSpeak server over SSH. Check that it is running, ...');

test('a missing SSH login and an unreachable server are told apart', () => {
  assert.equal(sshProblem(missing), 'missing');
  assert.equal(sshProblem(unreachable), 'unreachable');
  assert.equal(fileErrorMessage(missing, t), 'pages.files.unavailableSsh');
  assert.equal(fileErrorMessage(unreachable, t), 'pages.files.sshConnectFailed');
});

test('other failures are no SSH problem', () => {
  assert.equal(sshProblem(refused('Invalid path')), null);
  assert.equal(sshProblem({ response: { data: '<html>502</html>' } }), null);
  assert.equal(sshProblem(new Error('Network Error')), null);
  assert.equal(sshProblem(null), null);
});

test('every reason the backend names has a text in English and German', () => {
  const codes = [768, 2048, 2050, 2051, 2052, 2054, 2568, 'FILE_GONE', 'FOLDER_GONE', 'FOLDER_NOT_CREATED',
    'TARGET_EXISTS', 'TARGET_CHANNEL_GONE', 'TARGET_FOLDER_GONE', 'QUERY_TIMEOUT', 'QUERY_LOST'];
  for (const lang of ['en', 'de']) {
    const texts = JSON.parse(readFileSync(new URL(`../src/locales/${lang}/translation.json`, import.meta.url), 'utf8'));
    const lookup = ((key: string) => key.split('.').reduce((node, part) => node?.[part], texts)) as any;
    for (const code of codes) {
      assert.equal(typeof fileErrorMessage({ response: { status: 502, data: { code, error: 'x' } } }, lookup), 'string', `${lang} ${code}`);
      assert.notEqual(fileErrorMessage({ response: { status: 502, data: { code, error: 'x' } } }, lookup), 'x', `${lang} ${code}`);
    }
  }
});

test('a missing right is named as the one to grant, not as what the channel asks for', () => {
  const values = ((_key: string, options: any) => options.permission) as any;
  assert.equal(fileErrorMessage({ response: { data: { code: 2568, failedPermission: 'i_ft_needed_directory_create_power' } } }, values), 'i_ft_directory_create_power');
});

test('an answer without a reason says at least where to look', () => {
  assert.equal(fileErrorMessage({ response: { status: 500, data: { error: 'Internal server error' } } }, t), 'pages.files.errors.internal');
  assert.equal(fileErrorMessage({ response: { status: 502, data: '<html>' } }, t), 'pages.permissions.why.error.network');
  assert.equal(fileErrorMessage({ response: { status: 418, data: '<html>' } }, t), 'pages.files.errors.noReason');
});
