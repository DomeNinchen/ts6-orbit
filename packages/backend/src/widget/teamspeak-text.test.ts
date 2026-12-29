import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTsInline, parseTsText, type TsInline } from '@ts6/common';

// What the TeamSpeak 6 client shows for a channel description (#707), as a tree for React, never HTML.

/** Short form: text as it is, every other node as type(children). */
const brief = (nodes: TsInline[]): string => nodes.map((n) => {
  if (n.type === 'text') return n.text;
  if (n.type === 'code') return `code(${n.text})`;
  if (n.type === 'image') return `image(${n.cid}${n.path}${n.width ? ` ${n.width}x${n.height ?? ''}` : ''})`;
  const extra = n.type === 'link' ? `${n.href} ` : n.type === 'color' ? `${n.color} ` : n.type === 'size' ? `${n.step} ` : '';
  return `${n.type}(${extra}${brief(n.children)})`;
}).join('');
const inline = (s: string) => brief(parseTsInline(s));

test('BBCode: nested tags, any case, colour and size as the client takes them', () => {
  assert.equal(inline('a [B]b [i]c[/i][/b] [u]d[/u] [s]e[/s]'), 'a bold(b italic(c)) underline(d) strike(e)');
  assert.equal(inline('[b]x[b]y[/b]z[/b]'), 'bold(xbold(y)z)');
  assert.equal(inline('[color=red]a[/color][color=#ff0000]b[/color][color=rgb(1,2,3)]c[/color]'), 'color(red a)color(#ff0000 b)color(rgb(1,2,3) c)');
  assert.equal(inline('[size=+2]a[/size][size=-3]b[/size]'), 'size(2 a)size(-3 b)');
  // A value the client does not know: the tag goes, the text stays
  assert.equal(inline('[size=20px]a[/size][size=+5]b[/size][color="red"]c[/color][color=red;x]d[/color]'), 'abcd');
});

test('tags the client does not know, and open ones, stay text', () => {
  for (const s of ['[list][*]a[/list]', '[quote]a[/quote]', '[code]a[/code]', '[b]open', 'x[/b]', '[]', '[b']) assert.equal(inline(s), s);
});

test('links and pictures: unsafe addresses do not open, pictures come from channels only', () => {
  assert.equal(inline('[url=https://a.example]x[/url] [url]https://b.example[/url]'), 'link(https://a.example x) link(https://b.example https://b.example)');
  assert.equal(inline('[url=javascript:alert(1)]x[/url][y](javascript:alert)'), 'link(null x)link(null y)');
  assert.equal(inline('[URL]www.teamspeak.com[/URL] www.d.example.'), 'link(https://www.teamspeak.com www.teamspeak.com) link(https://www.d.example www.d.example).');
  assert.equal(inline('see https://c.example/a_b_c, ok'), 'see link(https://c.example/a_b_c https://c.example/a_b_c), ok');
  assert.equal(inline('[img=40x20]ts3image://ts6?port=9987&channel=5&path=/&filename=a%20b.png[/img]'), 'image(5/a b.png 40x20)');
  assert.equal(inline('[img]https://a.example/x.png[/img]'), '[img]https://a.example/x.png[/img]');
});

test('Markdown marks need text inside and leave ordinary text alone', () => {
  assert.equal(inline('**a** __b__ *c* _d_ ***e*** ~~f~~ `**g**`'), 'bold(a) bold(b) italic(c) italic(d) bold(italic(e)) strike(f) code(**g**)');
  assert.equal(inline('==a== ++b++ ||c|| x^2^ H~2~O'), 'mark(a) insert(b) spoiler(c) xsup(2) Hsub(2)O');
  assert.equal(inline('5 * 3 * 2, snake_case_name, a ~ b ~ c, 1^ 2^, \\*x\\*'), '5 * 3 * 2, snake_case_name, a ~ b ~ c, 1^ 2^, *x*');
});

test('blocks: every line on its own, lists, tasks, quote, rule, code, alignment over several lines', () => {
  const kinds = (s: string) => parseTsText(s).map((b) => b.type);
  assert.deepEqual(kinds('a\nb\n\n# c\n[hr]\n---\n> d\n> e\n```\n[b]x[/b]\n```\n[center]\nf\ng\n[/center]'), ['line', 'line', 'line', 'heading', 'rule', 'rule', 'quote', 'code', 'align']);
  const [list] = parseTsText('- [x] a\n- [ ] b\n- c');
  assert.deepEqual(list.type === 'list' && list.items.map((x) => [x.done, brief(x.content)]), [[true, 'a'], [false, 'b'], [undefined, 'c']]);
  const [numbers] = parseTsText('3. a\n4. b');
  assert.deepEqual(numbers.type === 'list' && [numbers.ordered, numbers.start, numbers.items.length], [true, 3, 2]);
  // An inline tag does not reach over a line break
  assert.deepEqual(parseTsText('[b]a\nb[/b]').map((b) => b.type === 'line' && brief(b.content)), ['[b]a', 'b[/b]']);
});

test('the longest description parses fast, also a hostile one', () => {
  // CPU time, so a busy machine does not fail this
  const started = process.cpuUsage();
  for (const piece of ['[b]', '**a', '[url=x]', '*_', '`', '[color=red]x[/color]', '> ', '[center]\n', '||a']) parseTsText(piece.repeat(8192 / piece.length));
  for (const [open, close] of [['[b]', '[/b]'], ['[center]\n', '\n[/center]'], ['[color=red]', '[/color]']]) parseTsText(open.repeat(400) + 'x' + close.repeat(400));
  const ms = process.cpuUsage(started).user / 1000;
  assert.ok(ms < 3000, `${ms} ms`);
});
