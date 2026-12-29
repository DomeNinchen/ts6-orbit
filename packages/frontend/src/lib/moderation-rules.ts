import type { ModerationRule, ModerationRuleAction } from '@ts6/common';

/** A rule as the settings form holds it: numbers as typed, the duration in one unit. */
export interface RuleDraft {
  warnings: string;
  days: string;
  action: ModerationRuleAction;
  amount: string;
  unit: 'minutes' | 'hours' | 'days' | 'permanent';
  sgid: number | null;
}

const UNIT_MS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };

export const NEW_RULE: RuleDraft = { warnings: '3', days: '30', action: 'ban', amount: '1', unit: 'days', sgid: null };

/** In the largest unit that fits exactly. */
export function draftOf(r: ModerationRule): RuleDraft {
  const unit = (['days', 'hours', 'minutes'] as const).find((u) => r.durationMs % UNIT_MS[u] === 0) ?? 'minutes';
  const length = r.durationMs ? { amount: String(r.durationMs / UNIT_MS[unit]), unit } : { amount: '1', unit: r.action === 'ban' ? 'permanent' as const : 'days' as const };
  return { warnings: String(r.warnings), days: String(r.days), action: r.action, ...length, sgid: r.sgid };
}

/** Whole seconds, as TeamSpeak counts them; what cannot be read becomes NaN and is refused by moderationRuleProblem. */
export function ruleOf(d: RuleDraft): ModerationRule {
  const number = (text: string) => (text.trim() ? Number(text.replace(',', '.')) : Number.NaN);
  const durationMs = d.action === 'kick' || (d.action === 'ban' && d.unit === 'permanent') ? 0
    : d.unit === 'permanent' ? Number.NaN : Math.round((number(d.amount) * UNIT_MS[d.unit]) / 1000) * 1000 || Number.NaN;
  return { warnings: number(d.warnings), days: number(d.days), action: d.action, durationMs, sgid: d.action === 'group' ? d.sgid : null };
}
