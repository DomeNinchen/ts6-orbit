import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { MUSIC_DIR } from './audio/media-dirs.js';
import { Blocklist, linkKey, normalizeBlockValue, songFacts } from './music-blocklist.js';
import { RequestLimiter } from './request-limits.js';

const word = (w: string) => new Blocklist([{ kind: 'word', value: normalizeBlockValue('word', w) }]);
const hits = (list: Blocklist, text: string) => list.find({ texts: [text] }) !== null;

test('blocked words: whole words in any case, * for the rest of a word', () => {
  const ass = word('Ass');
  assert.ok(hits(ass, 'KICK ASS!'));
  assert.ok(hits(ass, '[ass] live'));
  assert.ok(!hits(ass, 'Bass Classics'), 'not inside another word');
  assert.ok(hits(word('ass*'), 'assassin'));
  assert.ok(!hits(word('ass*'), 'Bass'));
  assert.ok(hits(word('*core'), 'Nightcore Mix'));
  assert.ok(hits(word('über'), 'ÜBER den Wolken'), 'umlauts');
  assert.ok(!hits(word('ber'), 'über'), 'an umlaut is part of the word');
  assert.ok(hits(word('last christmas'), 'Wham! - Last   Christmas'));
  assert.ok(!hits(word('last christmas'), 'Last Xmas Christmas'));
  assert.ok(hits(word('a.b (c)'), 'x a.b (c) y') && !hits(word('a.b'), 'axb'), 'no regular expression gets in');
  assert.ok(word('foo').find({ texts: ['nice', 'Foo Fighters'] }), 'the artist counts too');
});

test('a word with wildcards cannot stall the check', () => {
  const started = Date.now();
  hits(word('*a*a*b'), 'a'.repeat(50_000));
  linkKey(`https://example.com/${'/'.repeat(100_000)}x`);
  assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
});

test('blocked sites, channels and links', () => {
  const list = new Blocklist([
    { kind: 'domain', value: normalizeBlockValue('domain', 'https://www.SoundCloud.com/discover') },
    { kind: 'channel', value: normalizeBlockValue('channel', 'https://www.youtube.com/@RickAstleyYT/videos') },
    { kind: 'channel', value: normalizeBlockValue('channel', 'UCabcdefghijklmnopqrstuv') },
    { kind: 'url', value: normalizeBlockValue('url', 'https://youtu.be/dQw4w9WgXcQ?si=abc') },
  ]);
  assert.equal(list.find({ urls: ['https://m.soundcloud.com/a/b'] })?.value, 'soundcloud.com');
  assert.equal(list.find({ urls: ['https://notsoundcloud.com/a'] }), null);
  assert.equal(list.find({ channels: ['@rickastleyyt'] })?.kind, 'channel');
  assert.equal(list.find({ channels: [undefined, 'UCabcdefghijklmnopqrstuv'] })?.kind, 'channel');
  for (const url of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=x', 'https://music.youtube.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/shorts/dQw4w9WgXcQ', 'http://youtu.be/dQw4w9WgXcQ']) {
    assert.equal(list.find({ urls: [url] })?.kind, 'url', url);
  }
  assert.equal(list.find({ urls: ['https://www.youtube.com/watch?v=xxxxxxxxxxx'] }), null);
  assert.ok(new Blocklist([{ kind: 'domain', value: normalizeBlockValue('domain', 'youtube.com') }]).find({ urls: ['https://youtu.be/dQw4w9WgXcQ'] }), 'a short link is the same site');
  assert.ok(new Blocklist([{ kind: 'domain', value: normalizeBlockValue('domain', 'www.youtu.be') }]).find({ urls: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'] }));
  assert.throws(() => list.check({ urls: ['https://soundcloud.com/a'] }), (e: any) => e.statusCode === 403 && e.code === 'MUSIC_BLOCKED_DOMAIN' && /soundcloud\.com/.test(e.message));
});

test('entries that cannot work are refused', () => {
  for (const [kind, value] of [['word', '  '], ['word', '**'], ['word', 'a*b*c*d*'], ['domain', 'localhost'], ['domain', 'two words.de'], ['url', 'youtube.com/watch'], ['url', 'file:///etc/passwd'], ['channel', 'https://example.com/@x'], ['word', 'x'.repeat(301)]] as const) {
    assert.throws(() => normalizeBlockValue(kind, value), (e: any) => e.statusCode === 400, `${kind} "${value}"`);
  }
  assert.equal(normalizeBlockValue('word', '  Last   CHRISTMAS '), 'last christmas');
  assert.equal(normalizeBlockValue('channel', 'Rick Astley'), 'Rick Astley');
  assert.equal(linkKey('ytsearch1:foo'), null);
});

test('a kept request without a link is known by its file name, an upload is not', () => {
  const song = { title: 'T', artist: null, sourceUrl: null };
  assert.deepEqual(songFacts({ ...song, filePath: path.join(MUSIC_DIR, 'dQw4w9WgXcQ.opus') }).urls, ['https://www.youtube.com/watch?v=dQw4w9WgXcQ']);
  assert.deepEqual(songFacts({ ...song, filePath: path.join(MUSIC_DIR, '1', 'dQw4w9WgXcQ.opus') }).urls, [null]);
});

test('request limit: N pass, N+1 is refused until the first one is old enough; a failed one is taken back', () => {
  const limiter = new RequestLimiter();
  const min = 60_000;
  limiter.take('1/a', 2, 10, 0);
  const takeBack = limiter.take('1/a', 2, 10, 1 * min);
  assert.throws(() => limiter.take('1/a', 2, 10, 2 * min), (e: any) => e.statusCode === 429 && /in 8 min/.test(e.message));
  limiter.take('1/b', 2, 10, 2 * min);
  limiter.take('2/a', 2, 10, 2 * min);
  takeBack();
  limiter.take('1/a', 2, 10, 3 * min);
  assert.throws(() => limiter.take('1/a', 2, 10, 4 * min));
  limiter.take('1/a', 2, 10, 10 * min);
});
