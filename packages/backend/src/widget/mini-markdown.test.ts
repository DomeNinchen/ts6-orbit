import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMdInline, parseMiniMarkdown } from '@ts6/common';

// The public page's rules/FAQ format (#555): a tree for React to render, never HTML.

test('blocks: headings, paragraphs with line breaks, both list kinds', () => {
  const blocks = parseMiniMarkdown('# Title\n## Sub\n### Small\n#### four\n\nline one\nline two\n\n- a\n* b\n1. c\n2) d\n\nafter');
  assert.deepEqual(blocks.map((b) => b.type), ['heading', 'heading', 'heading', 'paragraph', 'paragraph', 'list', 'list', 'paragraph']);
  assert.deepEqual(blocks.slice(0, 3).map((b: any) => b.level), [1, 2, 3]);
  assert.deepEqual(blocks[3], { type: 'paragraph', lines: [[{ type: 'text', text: '#### four' }]] });
  assert.equal((blocks[4] as any).lines.length, 2);
  assert.deepEqual([(blocks[5] as any).ordered, (blocks[5] as any).items.length], [false, 2]);
  assert.deepEqual([(blocks[6] as any).ordered, (blocks[6] as any).items.length], [true, 2]);
  assert.deepEqual(parseMiniMarkdown('a\r\n\r\nb').length, 2);
  assert.deepEqual(parseMiniMarkdown(''), []);
});

test('inline: bold, italic, http(s) links; markers need text inside', () => {
  assert.deepEqual(parseMdInline('a **b** *c* [d](https://example.org/x?y=1)'), [
    { type: 'text', text: 'a ' }, { type: 'bold', text: 'b' }, { type: 'text', text: ' ' }, { type: 'italic', text: 'c' },
    { type: 'text', text: ' ' }, { type: 'link', text: 'd', href: 'https://example.org/x?y=1' },
  ]);
  assert.deepEqual(parseMdInline('5 * 3 * 2'), [{ type: 'text', text: '5 * 3 * 2' }]);
  assert.deepEqual(parseMdInline('**open'), [{ type: 'text', text: '**open' }]);
  assert.equal(parseMdInline('[a](http://x.de)')[0].type, 'link');
});

test('unsafe input stays text: script, HTML, javascript:/data:/relative links', () => {
  for (const s of ['[x](javascript:alert(1))', '[x](JavaScript:alert(1))', '[x](data:text/html,hi)', '[x](/admin)', '[x](//evil.org)', '[x](vbscript:x)']) {
    assert.deepEqual(parseMdInline(s), [{ type: 'text', text: s }], s);
  }
  const html = '<script>alert(1)</script><img src=x onerror=alert(1)>';
  assert.deepEqual(parseMiniMarkdown(html), [{ type: 'paragraph', lines: [[{ type: 'text', text: html }]] }]);
  // a quote cannot break out of the href either
  assert.equal(parseMdInline('[x](https://a.org/"onmouseover=alert(1))')[0].type, 'text');
});

test('a line of a heading or list needs text behind the marker', () => {
  const kind = (line: string) => parseMiniMarkdown(line).map((b) => [b.type, (b as any).content ?? (b as any).items?.[0] ?? (b as any).lines[0]].flat()).flat().map((x: any) => x.text ?? x).join(':');
  const cases = { '# a': 'heading:a', '##  a b ': 'heading:a b', '#': 'paragraph:#', '#a': 'paragraph:#a', '#### a': 'paragraph:#### a', '-  a': 'list:a', '-a': 'paragraph:-a', '1)  a b': 'list:a b', '1234567890. a': 'paragraph:1234567890. a', '# \u2028a': 'heading:a', '# a\u2028b': 'paragraph:# a\u2028b' };
  for (const [line, expected] of Object.entries(cases)) assert.equal(kind(line), expected, JSON.stringify(line));
});

test('the text of a link has at most 1000 characters', () => {
  const link = (n: number) => `[${'a'.repeat(n)}](https://a.org)`;
  assert.deepEqual(parseMdInline(link(1000)).map((x) => x.type), ['link']);
  assert.deepEqual(parseMdInline(link(1001)), [{ type: 'text', text: link(1001) }]);
  assert.deepEqual(parseMdInline(`[${link(3)}`).map((x) => [x.type, x.text]), [['link', '[aaa']]);
});

test('a long text without an end to its markers is little work', () => {
  const t0 = performance.now();
  for (const text of ['['.repeat(20_000), `# ${' '.repeat(200_000)}a\u2028b`, `- ${' '.repeat(200_000)}a\u2028b`, `1. ${' '.repeat(200_000)}a\u2028b`]) assert.equal(parseMiniMarkdown(text).length, 1);
  assert.ok(performance.now() - t0 < 2000);
});
