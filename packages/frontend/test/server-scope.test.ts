import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canShowAllServers, isOnServer } from '../src/lib/server-scope.ts';

test('canShowAllServers: only the listed pages, not the pages below them', () => {
  assert.equal(canShowAllServers('/dashboard'), true);
  assert.equal(canShowAllServers('/bots'), true);
  assert.equal(canShowAllServers('/server-stats'), true);
  assert.equal(canShowAllServers('/bots/'), true);
  assert.equal(canShowAllServers('/bots/12'), false);
  assert.equal(canShowAllServers('/bots/approvals/12'), false);
  assert.equal(canShowAllServers('/bots/approvals'), true);
  assert.equal(canShowAllServers('/connection-journal'), true);
  assert.equal(canShowAllServers('/change-log'), false);
  assert.equal(canShowAllServers('/settings'), false);
  assert.equal(canShowAllServers('/settings', '?tab=streaming'), true);
  assert.equal(canShowAllServers('/settings', '?tab=youtube'), false);
  assert.equal(canShowAllServers('/channels', '?tab=streaming'), false);
  assert.equal(canShowAllServers('/channels'), false);
});

test('isOnServer: connection and virtual server have to match', () => {
  const flow = { serverConfigId: 1, virtualServerId: 2 };
  assert.equal(isOnServer(flow, 1, 2), true);
  assert.equal(isOnServer(flow, 1, 1), false);
  assert.equal(isOnServer(flow, 2, 2), false);
  // WebQuery sends ids as text, and the selector stores them as they come.
  assert.equal(isOnServer(flow, 1, '2' as unknown as number), true);
});

test('isOnServer: without a virtual server the connection decides', () => {
  const flow = { serverConfigId: 1, virtualServerId: 2 };
  assert.equal(isOnServer(flow, 1, null), true);
  assert.equal(isOnServer(flow, 2, null), false);
});
