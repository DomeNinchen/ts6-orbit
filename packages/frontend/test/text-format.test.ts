import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSelection, prefixLines, wrapSelection } from '../src/lib/text-format.ts';

test('a tag goes around every selected line on its own, behind list and heading marks (#707)', () => {
  const value = 'intro\n- one\n\n# two\n3. three';
  const edit = wrapSelection(value, 6, value.length, '[b]', '[/b]', 'x');
  assert.equal(edit.text, 'intro\n- [b]one[/b]\n\n# [b]two[/b]\n3. [b]three[/b]');
  assert.equal(edit.text.slice(edit.start, edit.end), edit.text.slice(6));
});

test('inside a line and without a selection', () => {
  assert.equal(wrapSelection('a - b', 2, 5, '[i]', '[/i]', 'x').text, 'a [i]- b[/i]');
  const edit = wrapSelection('ab', 1, 1, '[b]', '[/b]', 'text');
  assert.deepEqual([edit.text, edit.text.slice(edit.start, edit.end)], ['a[b]text[/b]b', 'text']);
});

test('list marks go to the start of every selected line', () => {
  assert.equal(prefixLines('a\nbc\nd', 3, 6, '- ').text, 'a\n- bc\n- d');
  // With only a caret nothing is left selected, or the next key would delete the line
  assert.deepEqual(prefixLines('Rule one', 8, 8, '- '), { text: '- Rule one', start: 10, end: 10 });
  assert.equal(prefixLines('\nabc', 0, 0, '- ').text, '- \nabc');
});

test('a link goes around every selected line, with the first address selected', () => {
  const edit = linkSelection('- Website\nForum', 0, 15, 'x');
  assert.equal(edit.text, '- [url=https://]Website[/url]\n[url=https://]Forum[/url]');
  assert.deepEqual([edit.start, edit.end], [7, 15]);
  assert.equal(linkSelection('', 0, 0, 'x').text, '[url=https://]x[/url]');
});
