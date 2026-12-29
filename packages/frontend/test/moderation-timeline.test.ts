import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timelineOf } from '../src/lib/moderation-timeline.ts';

test('timelineOf: one history over everything the file holds, newest first, moves only when asked for', () => {
  const at = (day: number) => `2026-12-0${day}T10:00:00.000Z`;
  const file: any = {
    actions: [{ id: 2, kind: 'move', createdAt: at(5) }, { id: 1, kind: 'ban', createdAt: at(1) }],
    warnings: [{ id: 1, createdAt: at(3) }],
    temporaryGroups: [{ id: 1, grantedAt: at(4) }],
    cases: [{ id: 1, createdAt: at(2) }],
    decisions: [{ id: 1, createdAt: at(6) }],
  };
  assert.deepEqual(timelineOf(file, true).map((e) => e.key), ['d1', 'a2', 'g1', 'w1', 'c1', 'a1']);
  assert.deepEqual(timelineOf(file, false).map((e) => e.key), ['d1', 'g1', 'w1', 'c1', 'a1']);
});
