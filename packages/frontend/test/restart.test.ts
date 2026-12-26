import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBackend, useRestartStore } from '../src/stores/restart.store.ts';

let asked = 0;
const answer = (res: () => Response) => { globalThis.fetch = async () => { asked++; return res(); }; };
const backend = (bootId?: string) => answer(() => Response.json({ status: 'ok', bootId }));
const suspect = async () => {
  await useRestartStore.getState().suspect();
  const { down, restarts } = useRestartStore.getState();
  return { down, restarts };
};

test('a restart counts once, and only when another boot id answers', async () => {
  backend('a');
  assert.deepEqual(await suspect(), { down: false, restarts: 0 }, 'the first answer only sets the id');
  assert.deepEqual(await suspect(), { down: false, restarts: 0 });
  backend();
  assert.deepEqual(await suspect(), { down: false, restarts: 0 }, 'an older backend has no id');
  answer(() => new Response('<html>Sign in</html>'));
  assert.deepEqual(await suspect(), { down: false, restarts: 0 }, "a proxy's page is no backend");
  backend('b');
  assert.deepEqual(await suspect(), { down: false, restarts: 1 });
  assert.deepEqual(await suspect(), { down: false, restarts: 1 });

  answer(() => new Response('', { status: 502 }));
  assert.deepEqual(await suspect(), { down: true, restarts: 1 });
  asked = 0;
  await suspect();
  assert.equal(asked, 0, 'while it is down, only the overlay asks');

  // The overlay takes note of the new process, so the next check does not refresh the data again
  backend('c');
  assert.equal(await checkBackend(), 'restarted');
  useRestartStore.setState({ down: false });
  assert.deepEqual(await suspect(), { down: false, restarts: 1 });
});
