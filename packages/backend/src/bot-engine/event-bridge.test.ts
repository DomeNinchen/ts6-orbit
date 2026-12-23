import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventBridge } from './event-bridge.js';
import { SshQueryClient } from './ssh-query-client.js';
import { encrypt } from '../utils/crypto.js';
import { SSH_REQUIRED_MESSAGE, SSH_UNREACHABLE_MESSAGE, toSshAppError } from '../utils/ssh-query.js';

/** A bridge whose logins end the way `login` says; every login is counted and waits until the test lets it go on. */
function setup(login: (attempt: number) => Error | null, sshUsername: string | null = 'serveradmin') {
  const prisma = {
    tsServerConfig: {
      findUnique: async () => ({ id: 1, host: 'ts.test', sshPort: 10022, sshUsername, sshPassword: encrypt('TEST_ONLY') }),
    },
  };
  const waiting: Array<() => void> = [];
  let attempts = 0;
  mock.method(SshQueryClient.prototype, 'connect', async function (this: any) {
    const failure = login(++attempts);
    await new Promise<void>((resolve) => waiting.push(resolve));
    this.fatalError = failure?.message.includes('authentication') ?? false;
    if (failure) throw failure;
    this.connected = true;
  });
  mock.method(SshQueryClient.prototype, 'executeCommand', async (command: string) => `done ${command}`);
  mock.method(console, 'error', () => {});
  mock.method(console, 'log', () => {});

  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  const finishLogins = async () => { await settle(); waiting.splice(0).forEach((go) => go()); await settle(); };
  return { bridge: new EventBridge(prisma as any), attempts: () => attempts, finishLogins };
}

afterEach(() => { mock.timers.reset(); mock.restoreAll(); });

test('commands sent while the first login is running wait for it and share the connection', async () => {
  const { bridge, attempts, finishLogins } = setup(() => null);
  const answers = Promise.all(['a', 'b', 'c'].map((c) => bridge.executeCommand(1, 1, c)));
  await finishLogins();
  assert.deepEqual(await answers, ['done a', 'done b', 'done c']);
  assert.equal(attempts(), 1);
});

test('a server that is not reachable at first is connected as soon as it is', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const { bridge, attempts, finishLogins } = setup((n) => (n === 1 ? new Error('connect ECONNREFUSED') : null));
  const first = assert.rejects(bridge.executeCommand(1, 1, 'a'), /SSH not connected/);
  await finishLogins();
  await first;

  mock.timers.tick(1000);
  await finishLogins();
  assert.equal(attempts(), 2);
  assert.equal(await bridge.executeCommand(1, 1, 'b'), 'done b');
  await bridge.disconnectAllForConfig(1);
});

test('a request says whether the SSH login is missing or TeamSpeak cannot be reached with it', async () => {
  const answer = async ({ bridge, finishLogins }: ReturnType<typeof setup>) => {
    const failed = bridge.executeCommand(1, 1, 'a').then(() => assert.fail('no session, no answer'), toSshAppError);
    await finishLogins();
    const { statusCode, message } = await failed;
    await bridge.disconnectAllForConfig(1);
    return { statusCode, message };
  };
  assert.deepEqual(await answer(setup(() => null, null)), { statusCode: 400, message: SSH_REQUIRED_MESSAGE });
  for (const failure of ['connect ECONNREFUSED', 'All configured authentication methods failed']) {
    mock.restoreAll();
    assert.deepEqual(await answer(setup(() => new Error(failure))), { statusCode: 400, message: SSH_UNREACHABLE_MESSAGE }, failure);
  }
});

test('new credentials log in anew instead of waiting for the login they replace', async () => {
  const { bridge, attempts, finishLogins } = setup(() => null);
  const old = bridge.connectServer(1, 1);
  await new Promise((r) => setImmediate(r));
  await bridge.disconnectAllForConfig(1);
  const next = bridge.connectServer(1, 1);
  await finishLogins();
  await Promise.all([old, next]);
  assert.equal(attempts(), 2);
  assert.equal(bridge.isConnected(1, 1), true);
});
