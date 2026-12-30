import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serverGroupRoutes } from './server-groups.routes.js';
import { withBotRoutes } from './bot-routes.test-helpers.js';

test('a group for query logins is never deleted: the manager would lock itself out', async () => {
  const deleted: string[] = [];
  const client = { execute: async (_sid: number, command: string, params: any) => {
    if (command === 'servergrouplist') return [{ sgid: '2', name: 'Admin Server Query', type: '2' }, { sgid: '9', name: 'Team', type: '1' }];
    if (command === 'servergroupdel') deleted.push(params.sgid);
    return [];
  } };
  await withBotRoutes(async ({ send }) => {
    const refused = await send('DELETE', '/2', { skipBackup: true });
    assert.deepEqual([refused.status, refused.body.code, refused.body.details], [409, 'QUERY_GROUP', 'Admin Server Query']);
    assert.equal((await send('DELETE', '/9', { skipBackup: true })).status, 200);
    assert.deepEqual(deleted, ['9']);
  }, undefined, { path: 'servers/:configId/vs/:sid/server-groups', router: serverGroupRoutes, locals: { connectionPool: { getClient: () => client } } });
});
