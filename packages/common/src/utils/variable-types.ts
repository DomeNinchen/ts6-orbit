// Types of bot-flow variables (#50): every value is stored as text; the type says what that text
// must look like, and how conditions see it. Shared by the engine, the routes and the pages.

export const VARIABLE_TYPES = ['text', 'number', 'boolean', 'list', 'json'] as const;
export type VariableType = (typeof VARIABLE_TYPES)[number];

/** A stored or configured type; anything unknown (old rows, old flows) is text. */
export function asVariableType(v: unknown): VariableType {
  return (VARIABLE_TYPES as readonly unknown[]).includes(v) ? (v as VariableType) : 'text';
}

const TRUE = new Set(['true', '1', 'yes', 'ja', 'on']);
const FALSE = new Set(['false', '0', 'no', 'nein', 'off']);

const quote = (v: string) => JSON.stringify(v.length > 60 ? `${v.slice(0, 60)}…` : v);

/**
 * The value in the form it is stored for this type, or why it does not fit. Numbers are stored as
 * JS writes them (`1e3` -> `1000`), Yes/No as `true`/`false` (yes/no, ja/nein, 1/0, on/off accepted),
 * lists and JSON as compact JSON.
 */
export function normalizeVariableValue(value: string, type: VariableType): { ok: true; value: string } | { ok: false; error: string } {
  switch (type) {
    case 'text':
      return { ok: true, value };
    case 'number': {
      const n = value.trim() === '' ? Number.NaN : Number(value);
      return Number.isFinite(n) ? { ok: true, value: String(n) } : { ok: false, error: `expected a number, got ${quote(value)}` };
    }
    case 'boolean': {
      const v = value.trim().toLowerCase();
      if (TRUE.has(v)) return { ok: true, value: 'true' };
      if (FALSE.has(v)) return { ok: true, value: 'false' };
      return { ok: false, error: `expected yes/no (true/false), got ${quote(value)}` };
    }
    case 'list':
    case 'json': {
      let parsed: unknown;
      try { parsed = JSON.parse(value); } catch { return { ok: false, error: `expected ${type === 'list' ? 'a JSON list like ["a","b"]' : 'JSON'}, got ${quote(value)}` }; }
      if (type === 'list' && !Array.isArray(parsed)) return { ok: false, error: `expected a JSON list like ["a","b"], got ${quote(value)}` };
      return { ok: true, value: JSON.stringify(parsed) };
    }
  }
}

/** How a condition sees a stored value: numbers and Yes/No as such, lists and JSON as objects. Text keeps the old rule (numeric text is a number). */
export function typedVariableValue(value: string, type: VariableType): unknown {
  if (type === 'boolean') return value === 'true';
  if (type === 'list' || type === 'json') {
    try { return JSON.parse(value); } catch { return value; }
  }
  // Exactly the rule from before types (an empty value is 0), so existing conditions keep their meaning.
  const n = Number(value);
  return Number.isNaN(n) ? value : n;
}
