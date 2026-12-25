import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * Every base theme with every accent (110 combinations): text needs 4.5:1 on the surfaces it stands
 * on, field borders and focus rings need 3:1. Reads the tones from globals.css, so a new theme or a
 * changed tone is checked without touching this file.
 */
const css = readFileSync(new URL('../src/styles/globals.css', import.meta.url), 'utf8');

type Tokens = Record<string, string>;
const blocks = [...css.matchAll(/^ {2}((?::root|\.dark)(?::not\(\.dark\))?(?:\[data-(?:base-theme|accent)='[\w-]+'\])?) \{([^}]*)\}/gm)]
  .map(([, selector, body]) => ({
    selector,
    dark: selector.startsWith('.dark') || (selector === ':root' ? null : false),
    base: selector.match(/base-theme='([\w-]+)'/)?.[1],
    accent: selector.match(/accent='([\w-]+)'/)?.[1],
    tokens: Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()])) as Tokens,
  }));

const names = (key: 'base' | 'accent', dark: boolean) => [...new Set(blocks.filter((b) => b.dark === dark && b[key]).map((b) => b[key]!))];

function tokensFor(dark: boolean, base: string | undefined, accent: string): Tokens {
  const applies = blocks.filter((b) => (b.dark === null || b.dark === dark) && (!b.base || b.base === base) && (!b.accent || b.accent === accent));
  return Object.assign({}, ...applies.map((b) => b.tokens));
}

function rgb(tokens: Tokens, name: string): number[] {
  const value = tokens[name].replace(/^var\(--([\w-]+)\)$/, (_, other) => tokens[other]);
  const [h, s, l] = value.match(/[\d.]+/g)!.map(Number);
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  return [0, 8, 4].map((n) => {
    const k = (n + h / 30) % 12;
    return l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  });
}
const mix = (top: number[], under: number[], alpha: number) => top.map((v, i) => v * alpha + under[i] * (1 - alpha));
const luminance = (color: number[]) => color
  .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
function contrast(a: number[], b: number[]) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('all 11 base themes and 10 accents are found in globals.css', () => {
  // Daylight and Command Deck are the plain :root and .dark blocks.
  assert.equal(names('base', false).length + names('base', true).length + 2, 11);
  assert.equal(names('accent', false).length, 10);
  assert.deepEqual(names('accent', true), names('accent', false));
});

for (const dark of [false, true]) {
  for (const base of [undefined, ...names('base', dark)]) {
    test(`tones are readable in ${base ?? (dark ? 'command-deck' : 'daylight')}`, () => {
      const weak: string[] = [];
      for (const accent of names('accent', dark)) {
        const t = tokensFor(dark, base, accent);
        const check = (what: string, color: number[], background: number[], min: number) => {
          const value = contrast(color, background);
          if (value < min) weak.push(`${accent}: ${what} ${value.toFixed(2)} < ${min}`);
        };
        for (const surface of ['background', 'card', 'popover', 'muted']) {
          for (const text of ['foreground', 'muted-foreground', 'primary-text', 'destructive-text']) {
            check(`${text} on ${surface}`, rgb(t, text), rgb(t, surface), 4.5);
          }
          for (const outline of ['input', 'ring']) check(`${outline} on ${surface}`, rgb(t, outline), rgb(t, surface), 3);
        }
        // Badges and selected rows: the text on a 10 % tint of its own colour.
        check('primary-text on its tint', rgb(t, 'primary-text'), mix(rgb(t, 'primary'), rgb(t, 'card'), 0.1), 4.5);
        check('destructive-text on its tint', rgb(t, 'destructive-text'), mix(rgb(t, 'destructive'), rgb(t, 'card'), 0.1), 4.5);
        check('sidebar-foreground on sidebar', rgb(t, 'sidebar-foreground'), rgb(t, 'sidebar'), 4.5);
        check('sidebar-accent-foreground on sidebar-accent', rgb(t, 'sidebar-accent-foreground'), rgb(t, 'sidebar-accent'), 4.5);
        for (const solid of ['primary', 'destructive']) check(`${solid}-foreground on ${solid}`, rgb(t, `${solid}-foreground`), rgb(t, solid), 4.5);
      }
      assert.deepEqual(weak, []);
    });
  }
}
