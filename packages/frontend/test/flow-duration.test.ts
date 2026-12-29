import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDuration } from '../src/lib/flow-duration.ts';

test('a duration never shows 60 seconds', () => {
  assert.deepEqual([0, 420, 9_940, 9_960, 42_000, 59_600, 119_600, 185_000].map(formatDuration),
    ['0.0 s', '0.4 s', '9.9 s', '10 s', '42 s', '1 min 0 s', '2 min 0 s', '3 min 5 s']);
});
