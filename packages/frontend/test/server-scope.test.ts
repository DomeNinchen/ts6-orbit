import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canShowAllServers, isMusicBotOnServer, isOnServer } from '../src/lib/server-scope.ts';

test('canShowAllServers: only the listed pages, not the pages below them', () => {
  assert.equal(canShowAllServers('/dashboard'), true);
  assert.equal(canShowAllServers('/bots'), true);
  assert.equal(canShowAllServers('/server-stats'), true);
  assert.equal(canShowAllServers('/servers'), true);
  assert.equal(canShowAllServers('/bots/'), true);
  assert.equal(canShowAllServers('/bots/12'), false);
  assert.equal(canShowAllServers('/bots/approvals/12'), false);
  assert.equal(canShowAllServers('/bots/approvals'), true);
  assert.equal(canShowAllServers('/connection-journal'), true);
  assert.equal(canShowAllServers('/music-bots'), true);
  assert.equal(canShowAllServers('/system'), true);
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

test('isMusicBotOnServer: the voice port tells the virtual server', () => {
  // As WebQuery sends the list: numbers as text.
  const virtualServers = [{ virtualserver_id: '1', virtualserver_port: '9987' }, { virtualserver_id: '2', virtualserver_port: '9988' }];
  const bot = { serverConfigId: 1, voicePort: 9988 };
  assert.equal(isMusicBotOnServer(bot, 1, 2, virtualServers), true);
  assert.equal(isMusicBotOnServer(bot, 1, 1, virtualServers), false);
  // Another connection may use the same ports.
  assert.equal(isMusicBotOnServer(bot, 2, 2, virtualServers), false);
});

test('isMusicBotOnServer: a bot on no known virtual server shows for its whole connection', () => {
  const bot = { serverConfigId: 1, voicePort: 9999 };
  const virtualServers = [{ virtualserver_id: 1, virtualserver_port: 9987 }];
  assert.equal(isMusicBotOnServer(bot, 1, 1, virtualServers), true);
  assert.equal(isMusicBotOnServer(bot, 2, 1, virtualServers), false);
  // No list (voice-only or unreachable connection), or no virtual server chosen.
  assert.equal(isMusicBotOnServer(bot, 1, 1, []), true);
  assert.equal(isMusicBotOnServer({ serverConfigId: 1, voicePort: 9987 }, 1, null, virtualServers), true);
});
