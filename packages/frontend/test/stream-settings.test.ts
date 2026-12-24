import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedValues, commonValues } from '../src/lib/stream-settings.ts';

const shipped = {
  preset: '1080p', framerate: 60, bitrate: '6000k', volume: 10, idleStopMinutes: 0, maxVideoMinutes: 15, liveAudioEnabled: true, liveVideoEnabled: false, liveMaxMinutes: 0, maxStreams: 0,
};

test('commonValues: a field the connections differ in is missing', () => {
  assert.deepEqual(commonValues([shipped]), shipped);
  const { volume: _v, liveVideoEnabled: _l, ...same } = shipped;
  assert.deepEqual(commonValues([shipped, { ...shipped, volume: 0, liveVideoEnabled: true }]), same);
});

test('changedValues: only what was changed, so what differs stays different', () => {
  const common = commonValues([shipped, { ...shipped, volume: 0, liveVideoEnabled: true }]);
  assert.deepEqual(changedValues({}, common), {});
  assert.deepEqual(changedValues({ framerate: 30 }, common), { framerate: 30 });
  // Emptied or set back to what every connection has: nothing to save.
  assert.deepEqual(changedValues({ framerate: 60, bitrate: '', volume: '' }, common), {});
  // Falsy values count, also where the connections differ.
  assert.deepEqual(changedValues({ volume: 0, liveVideoEnabled: false, liveAudioEnabled: false }, common), { volume: 0, liveVideoEnabled: false, liveAudioEnabled: false });
});
