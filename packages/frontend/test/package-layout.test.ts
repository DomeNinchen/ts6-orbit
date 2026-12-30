import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerTemplateFile } from '@ts6/common';
import { changeChannel, changeList, channelRows, layoutOf, sameNames } from '../src/lib/package-layout.ts';

// 1 (2 (3), 4), 5
const TREE = [{ ref: 1, parent: 0 }, { ref: 2, parent: 1 }, { ref: 3, parent: 2 }, { ref: 4, parent: 1 }, { ref: 5, parent: 0 }];
/** "ref<parent" of every channel from the top down. */
const text = (channels: typeof TREE) => channels.map((c) => `${c.ref}<${c.parent}`).join(' ');

test('layoutOf: complete lists, flows and music bots by their place', () => {
  const group = { ref: 7, name: 'g', perms: {} };
  const file = { serverGroups: [group], channelGroups: [], channels: [{ ref: 1, parent: 0, fields: {}, perms: {} }], musicBots: [{}, {}], server: { settings: {} } } as unknown as ServerTemplateFile;
  assert.deepEqual(layoutOf(file), { serverGroups: [7], channelGroups: [], channels: [{ ref: 1, parent: 0 }], flows: [], musicBots: [0, 1], server: true });
});

test('changeList: moves by one place, stops at the ends, removes', () => {
  assert.deepEqual(changeList([1, 2, 3], 2, 'up'), [2, 1, 3]);
  assert.deepEqual(changeList([1, 2, 3], 2, 'down'), [1, 3, 2]);
  assert.deepEqual(changeList([1, 2, 3], 1, 'up'), [1, 2, 3]);
  assert.deepEqual(changeList([1, 2, 3], 3, 'down'), [1, 2, 3]);
  assert.deepEqual(changeList([1, 2, 3], 9, 'down'), [1, 2, 3]);
  assert.deepEqual(changeList([1, 2, 3], 2, 'remove'), [1, 3]);
});

test('channelRows: levels and neighbours, also of a list whose parents stand later', () => {
  assert.deepEqual(channelRows([...TREE].reverse()).map((r) => [r.ref, r.depth, r.above, r.below]),
    [[5, 0, undefined, 1], [1, 0, 5, undefined], [4, 1, undefined, 2], [2, 1, 4, undefined], [3, 2, undefined, undefined]]);
});

test('changeChannel: a channel takes everything below it along', () => {
  assert.equal(text(changeChannel(TREE, 1, 'down')), '5<0 1<0 2<1 3<2 4<1');
  assert.equal(text(changeChannel(TREE, 4, 'up')), '1<0 4<1 2<1 3<2 5<0');
  assert.equal(text(changeChannel(TREE, 5, 'in')), '1<0 2<1 3<2 4<1 5<1', 'last child of the one above');
  assert.equal(text(changeChannel(TREE, 2, 'out')), '1<0 4<1 2<0 3<2 5<0', 'right after its parent');
  assert.equal(text(changeChannel(TREE, 3, 'out')), '1<0 2<1 3<1 4<1 5<0');
  assert.equal(text(changeChannel(TREE, 2, 'remove')), '1<0 4<1 5<0');
  assert.deepEqual(changeChannel(changeChannel(TREE, 4, 'in'), 4, 'out'), TREE, 'in and out again is as before');
});

test('sameNames: only channels of one level', () => {
  const nameOf = (ref: number) => ([2, 4, 5].includes(ref) ? 'Lobby' : `C${ref}`);
  assert.deepEqual([...sameNames(TREE, nameOf)], [2, 4]);
  assert.equal(sameNames(changeChannel(TREE, 4, 'remove'), nameOf).size, 0);
});

test('changeChannel: what cannot be done changes nothing', () => {
  for (const [ref, change] of [[1, 'up'], [5, 'down'], [1, 'in'], [2, 'in'], [5, 'out'], [9, 'remove']] as const) assert.equal(changeChannel(TREE, ref, change), TREE, `${ref} ${change}`);
});
