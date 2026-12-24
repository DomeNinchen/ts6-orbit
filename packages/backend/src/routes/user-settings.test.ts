import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUserSetting } from '@ts6/common';

test('channelTreeIdleMinutes takes whole minutes from 1 to 1440 only', () => {
  assert.equal(parseUserSetting('channelTreeIdleMinutes', 5), 5);
  assert.equal(parseUserSetting('channelTreeIdleMinutes', 1), 1);
  assert.equal(parseUserSetting('channelTreeIdleMinutes', 1440), 1440);
  for (const bad of [0, -1, 1441, 2.5, '5', null, undefined, {}]) {
    assert.equal(parseUserSetting('channelTreeIdleMinutes', bad), null, String(bad));
  }
});

test('the area heights take auto, fill or whole pixels from 200 to 2000 only', () => {
  for (const key of [
    'channelTreeHeight', 'onlineGroupsHeight', 'botFlowsHeight', 'musicBotsHeight', 'supportQueueHeight',
    'filesHeight', 'iconsHeight', 'permissionsHeight', 'serverGroupsHeight',
  ] as const) {
    for (const ok of ['auto', 'fill', 200, 450, 2000]) assert.equal(parseUserSetting(key, ok), ok);
    for (const bad of [199, 2001, -300, 300.5, NaN, '600', 'Auto', '', null, undefined, {}, [300]]) {
      assert.equal(parseUserSetting(key, bad), null, `${key}: ${String(bad)}`);
    }
  }
});
