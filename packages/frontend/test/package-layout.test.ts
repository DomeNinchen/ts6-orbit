import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerTemplateFile } from '@ts6/common';
import { changeChannel, changeList, channelRows, hasNameProblem, instanceNames, layoutOf, nameProblems, sameNames, withChange } from '../src/lib/package-layout.ts';

// 1 (2 (3), 4), 5
const TREE = [{ ref: 1, parent: 0 }, { ref: 2, parent: 1 }, { ref: 3, parent: 2 }, { ref: 4, parent: 1 }, { ref: 5, parent: 0 }];
/** "ref<parent" of every channel from the top down. */
const text = (channels: typeof TREE) => channels.map((c) => `${c.ref}<${c.parent}`).join(' ');

test('layoutOf: complete lists, flows and music bots by their place', () => {
  const group = { ref: 7, name: 'g', perms: {} };
  const file = { serverGroups: [group], channelGroups: [], channels: [{ ref: 1, parent: 0, fields: {}, perms: {} }], musicBots: [{}, {}], server: { settings: {} } } as unknown as ServerTemplateFile;
  assert.deepEqual(layoutOf(file), { serverGroups: [7], channelGroups: [], channels: [{ ref: 1, parent: 0 }], flows: [], musicBots: [0, 1], server: true, changes: {} });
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
  const namesOf = (ref: number) => [[2, 4, 5].includes(ref) ? 'Lobby' : `C${ref}`];
  assert.deepEqual([...sameNames(TREE, namesOf)], [[2, 'Lobby'], [4, 'Lobby']]);
  assert.equal(sameNames(changeChannel(TREE, 4, 'remove'), namesOf).size, 0);
});

test('instanceNames: the first has the name itself', () => {
  assert.deepEqual(instanceNames('Team'), ['Team']);
  assert.deepEqual(instanceNames('Team', { count: 3 }), ['Team', 'Team 2', 'Team 3']);
  assert.deepEqual(instanceNames('Team', { name: ' Squad ', count: 2 }), ['Squad', 'Squad 2']);
});

test('nameProblems: finds clashes with an instance, empty names and names that get too long', () => {
  const file = {
    serverGroups: ['Crew', 'Crew 2', 'Guest'].map((name, i) => ({ ref: i + 1, name, perms: {} })),
    channelGroups: [{ ref: 1, name: 'x'.repeat(29), perms: {} }],
    channels: TREE.map((c) => ({ ...c, fields: { channel_name: [2, 5].includes(c.ref) ? 'Lobby' : `Room ${c.ref}` }, perms: {} })),
  } as unknown as ServerTemplateFile;
  const start = layoutOf(file);
  assert.equal(hasNameProblem(file, start), false, 'the same name on two levels is allowed');
  const clash = nameProblems(file, withChange(start, 'serverGroups', 1, { count: 2 })).serverGroups;
  assert.deepEqual([...clash], [[1, { kind: 'sameName', name: 'Crew 2', max: 30 }], [2, { kind: 'sameName', name: 'Crew 2', max: 30 }]]);
  const renamed = withChange(withChange(start, 'serverGroups', 1, { count: 2 }), 'serverGroups', 1, { name: 'Staff' });
  assert.deepEqual(renamed.changes.serverGroups, { 1: { count: 2, name: 'Staff' } });
  assert.equal(hasNameProblem(file, renamed), false);
  assert.equal(hasNameProblem(file, { ...withChange(start, 'serverGroups', 1, { count: 2 }), serverGroups: [1, 3] }), false, 'what was taken out is in nobody\'s way');
  assert.equal(nameProblems(file, withChange(start, 'serverGroups', 3, { name: '  ' })).serverGroups.get(3)?.kind, 'noName');
  assert.equal(nameProblems(file, withChange(start, 'channelGroups', 1, { count: 2 })).channelGroups.get(1)?.kind, 'longName');
  assert.deepEqual([...nameProblems(file, withChange(start, 'channels', 4, { name: 'Lobby' })).channels.keys()], [2, 4], 'not the one of another level');
});

test('changeChannel: what cannot be done changes nothing', () => {
  for (const [ref, change] of [[1, 'up'], [5, 'down'], [1, 'in'], [2, 'in'], [5, 'out'], [9, 'remove']] as const) assert.equal(changeChannel(TREE, ref, change), TREE, `${ref} ${change}`);
});
