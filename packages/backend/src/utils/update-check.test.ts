import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fetchLatestVersion, forceUpdateCheck, getCachedUpdateCheck } from './update-check.js';
import { cookieCheckFailure } from '../voice/audio/youtube.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const answer = (status: number, text = '', headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ content: Buffer.from(text).toString('base64') }), { status, headers });
const reasonOf = async (fetchLike: () => Promise<Response>) => {
  globalThis.fetch = fetchLike as typeof fetch;
  return fetchLatestVersion('packages/backend/package.json', /"version"\s*:\s*"([^"]+)"/, null).then((v) => v, (err) => `${err.code} ${err.details ?? ''}`.trim());
};

test('a version that could not be read says why', async () => {
  assert.equal(await reasonOf(async () => answer(200, '{ "version": "1.2.3" }')), '1.2.3');
  assert.equal(await reasonOf(async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); }), 'GITHUB_UNREACHABLE ENOTFOUND');
  assert.equal(await reasonOf(async () => { throw new DOMException('aborted', 'AbortError'); }), 'GITHUB_UNREACHABLE timeout');
  assert.equal(await reasonOf(async () => answer(401)), 'GITHUB_TOKEN_REJECTED');
  assert.equal(await reasonOf(async () => answer(403, '', { 'x-ratelimit-remaining': '0' })), 'GITHUB_RATE_LIMIT');
  assert.equal(await reasonOf(async () => answer(403, '', { 'x-ratelimit-remaining': '12' })), 'GITHUB_FAILED HTTP 403');
  assert.equal(await reasonOf(async () => new Response('<html>proxy</html>')), 'GITHUB_FAILED no version in packages/backend/package.json');
});

test('a failed update check keeps what GitHub said last and is reported as failed', async () => {
  globalThis.fetch = (async (url: string) => answer(200, url.includes('version.go') ? 'const Version = "98.0.0"' : '{ "version": "99.0.0" }')) as typeof fetch;
  const good = await forceUpdateCheck();
  assert.deepEqual([good.backend.latest, good.frontendLatest, good.sidecar.latest, good.failure], ['99.0.0', '99.0.0', '98.0.0', null]);
  assert.equal(good.backend.updateAvailable, true);

  globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
  await assert.rejects(forceUpdateCheck(), { code: 'GITHUB_UNREACHABLE' });
  const after = getCachedUpdateCheck();
  assert.deepEqual([after.backend.latest, after.backend.updateAvailable, after.checkedAt], ['99.0.0', true, good.checkedAt]);
  assert.equal(after.failure?.code, 'GITHUB_UNREACHABLE');
});

test('only an answer from YouTube counts as rejected cookies', () => {
  // As yt-dlp 2026.12.12 words them
  assert.equal(cookieCheckFailure('ERROR: [youtube:tab] WL: YouTube said: The playlist does not exist.\n', 1), null);
  assert.equal(cookieCheckFailure("ERROR: '/app/data/yt-cookies.txt' does not look like a Netscape format cookies file\n", 1)?.code, 'COOKIE_FILE_INVALID');
  const offline = cookieCheckFailure("ERROR: [youtube:tab] WL: Unable to download API page: HTTPSConnection(host='www.youtube.com', port=443): Failed to resolve 'www.youtube.com' ([Errno -3] Temporary failure in name resolution) (caused by TransportError(...))\n", 1);
  assert.equal(offline?.code, 'SOURCE_FAILED');
  assert.match(offline?.details ?? '', /Failed to resolve/);
});
