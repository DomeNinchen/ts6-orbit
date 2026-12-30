import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleTemplateTabs } from '../src/lib/template-tabs.ts';

test('visibleTemplateTabs: every kind needs its permissions, packages, deploying and cleaning up an admin', () => {
  assert.deepEqual(visibleTemplateTabs(() => true, true), ['serverGroup', 'channelGroup', 'channel', 'musicBot', 'flow', 'package', 'deploy', 'cleanup']);
  assert.deepEqual(visibleTemplateTabs(() => true, false), ['serverGroup', 'channelGroup', 'channel', 'musicBot', 'flow']);
  assert.deepEqual(visibleTemplateTabs((p) => p === 'groups.edit' || p === 'music.manage', false), ['musicBot']);
});
