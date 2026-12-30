import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExecutionContext, placeholdersOf } from './context.js';

const resolve = (template: string, eventData: Record<string, string>) =>
  new ExecutionContext({} as any, 1, 1, 1, 1, 'event', eventData).resolveTemplate(template);

test('placeholdersOf: where the placeholders of a text are', () => {
  // The text, then start and content of each. The same answers as the pattern /{{(.+?)}}/ gave that this search replaced.
  const cases: (string | number)[][] = [
    [''],
    ['x'],
    ['{{a}}', 0, 'a'],
    ['{{}}'],
    ['{{}}}', 0, '}'],
    ['{{}}}}', 0, '}'],
    ['{{{a}}}', 0, '{a'],
    ['{{a{{b}}', 0, 'a{{b'],
    ['{{a\nb}}'],
    ['{{a\n{{b}}', 4, 'b'],
    ['{{a\r\n}} {{b}}\r\n{{c}}', 8, 'b', 15, 'c'],
    ['x {{ event.a | round }} y {{var.b}}', 2, ' event.a | round ', 26, 'var.b'],
    ['{{a}'],
    ['{{a}}}}', 0, 'a'],
    ['{{\u2028}}'],
    ['{{a\u2029}} {{b}}', 7, 'b'],
    ['{{a}} {{a}}', 0, 'a', 6, 'a'],
    ['}}{{'],
    ['{{ }}', 0, ' '],
    ['{{a}}{{b}}', 0, 'a', 5, 'b'],
  ];
  for (const [text, ...found] of cases) assert.deepEqual(placeholdersOf(text as string).flatMap((p) => [p.start, p.inner]), found, JSON.stringify(text));
});

test('a value is put in as it is, whatever is in it', async () => {
  for (const name of ['$$ Boss $$', "$& $' $`", '$1', '{{event.b}}', '{{event.a}}']) {
    assert.equal(await resolve('Hi {{event.a}} and {{event.b}}, {{event.a}}!', { a: name, b: 'B' }), `Hi ${name} and B, ${name}!`);
  }
});

test('a long text of open braces is no work', async () => {
  const text = '{{'.repeat(200_000);
  const t0 = performance.now();
  assert.equal(await resolve(text, {}), text);
  assert.ok(performance.now() - t0 < 1000);
});

test('an expression compares and calculates, it defines nothing of its own', async () => {
  const prisma = { botVariable: { findMany: async () => [{ name: 'n', value: '5', type: 'number' }] } };
  const step: { conditionError?: string } = {};
  const ctx = new ExecutionContext(prisma as any, 1, 1, 1, 1, 'event', { name: 'Bob', groups: '6,10' }, undefined, { step, placeholder: () => {}, vars: new Map() } as any);
  const cases: [string, boolean][] = [
    ['event.name == "Bob" and var.n >= 5', true],
    ['event.name != "Bob" ? 1 : 0', false],
    ['hasGroup(event.groups, "1") == 0 and hasGroup(event.groups, "10") == 1', true],
    ['not (var.n * 2 > 10) or contains(event.name, "x")', true],
    ['lower(event.name) in ["bob", "al"]', true],
    ['var.n = 5', false],
    ['x = 5', false],
    ['f(x) = x + 1; f(2)', false],
  ];
  for (const [expression, expected] of cases) assert.equal(await ctx.evaluateCondition(expression), expected, expression);
  assert.match(step.conditionError ?? '', /Unknown character "="/);
});
