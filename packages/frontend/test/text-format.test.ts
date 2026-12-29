import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prefixLines, wrapSelection } from '../src/lib/text-format.ts';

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
  assert.equal(prefixLines('', 0, 0, '- ').text, '- ');
});
