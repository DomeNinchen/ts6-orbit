import { test } from 'node:test';
import assert from 'node:assert/strict';
import { channelBannerFile, channelBannerPath, channelBannerUrl } from './channel-banner.js';

test('the address has the form the TS6 client shows', () => {
  assert.equal(channelBannerUrl('ts.example.com', '9987', 7, '/a.png'), 'ts3image://ts.example.com?port=9987&channel=7&path=/&filename=a.png');
  assert.equal(channelBannerUrl('fd00::1', '9987', 7, '/my dir/x 2.png'), 'ts3image://[fd00::1]?port=9987&channel=7&path=/&filename=my%20dir/x%202.png');
});

test('every name survives the way there and back', () => {
  for (const path of ['/a.png', '/sub/deep/a.png', '/a&b #1/x&#+%3=?.png', '/möö/xü.png', '/sub/x%2F6.png']) {
    assert.equal(channelBannerPath(channelBannerUrl('h', '9987', 7, path), 7), path);
  }
});

test('addresses written by hand are recognised', () => {
  assert.equal(channelBannerPath('ts3image://h?port=9987&channel=7&path=/sub/&filename=a.png', 7), '/sub/a.png');
  assert.equal(channelBannerPath('ts3image://h?filename=a%20b.png&path=/&channel=7&isDir=0', 7), '/a b.png');
});

test('a file in another channel is found with its channel (#604)', () => {
  assert.deepEqual(channelBannerFile('ts3image://other.host?port=1&channel=12&path=/sub&filename=x%20y.png'), { cid: 12, path: '/sub/x y.png' });
  for (const channel of ['', '0', '-1', '1e3', '7x']) assert.equal(channelBannerFile(`ts3image://h?channel=${channel}&path=/&filename=a.png`), null, channel);
});

test('anything that is not a file of this channel is not one', () => {
  for (const url of ['', 'https://example.com/a.png?channel=7&filename=a.png', 'ts3image://h?channel=70&path=/&filename=a.png', 'ts3image://h?channel=7&path=/', 'ts3image://h?channel=7&path=/&filename=%', 'ts3image://h']) {
    assert.equal(channelBannerPath(url, 7), null, url);
  }
});
