import { test } from 'node:test';
import assert from 'node:assert/strict';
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
