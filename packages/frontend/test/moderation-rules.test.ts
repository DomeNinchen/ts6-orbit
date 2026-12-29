import test from 'node:test';
import assert from 'node:assert/strict';
import { moderationRuleProblem, type ModerationRule } from '@ts6/common';
import { draftOf, NEW_RULE, ruleOf } from '../src/lib/moderation-rules.ts';

const rule = (over: Partial<ModerationRule>): ModerationRule => ({ warnings: 3, days: 30, action: 'ban', durationMs: 86_400_000, sgid: null, ...over });

test('a rule comes out of the form as it went in', () => {
  for (const r of [rule({}), rule({ durationMs: 0 }), rule({ durationMs: 5_400_000 }), rule({ durationMs: 90_000 }), rule({ action: 'kick', durationMs: 0 }), rule({ action: 'group', sgid: 8, durationMs: 3_600_000 })]) {
    assert.deepEqual(ruleOf(draftOf(r)), r);
  }
});

test('what cannot be used is refused, never turned into something else', () => {
  const problem = (over: object) => moderationRuleProblem(ruleOf({ ...NEW_RULE, ...over }), [8]);
  assert.equal(problem({}), null);
  assert.equal(problem({ amount: '1,5' }), null);
  // An empty or zero duration must not become a permanent ban.
  for (const bad of [{ amount: '' }, { amount: '0' }, { amount: 'x' }, { amount: '9999' }, { warnings: '' }, { warnings: '0' }, { days: '1.5' }, { action: 'group' }, { action: 'group', sgid: 8, unit: 'permanent' }]) {
    assert.ok(problem(bad), JSON.stringify(bad));
  }
});
