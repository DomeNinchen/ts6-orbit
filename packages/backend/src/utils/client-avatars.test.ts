import { test } from 'node:test';
import assert from 'node:assert/strict';
import { avatarOwner } from './client-avatars.js';

test('the file name of an avatar names its owner, both lengths of unique ID (#707)', () => {
  const hashOf = (uid: string) => [...Buffer.from(uid, 'base64')].map((b) => String.fromCharCode(97 + (b >> 4), 97 + (b & 15))).join('');
  for (const uid of ['hDNCtjCO+IxzoL7+ZVdOYO3YXFIyGgcKOWzjYYmYLwk=', '5bQb7o1fVnXcvBtZ7mW4Ncz4Qso=']) {
    assert.deepEqual(avatarOwner(`avatar_${hashOf(uid)}`), { uid, hash: hashOf(uid) });
  }
  assert.equal(avatarOwner('avatar_ap')?.uid, 'Dw==');
});

test('other files, and names that are no hash, are no avatar', () => {
  for (const name of ['icon_123', 'icons', 'avatar_', 'avatar_a', 'avatar_xy', 'avatar_../aa', 'xavatar_aa']) assert.equal(avatarOwner(name), null);
});
