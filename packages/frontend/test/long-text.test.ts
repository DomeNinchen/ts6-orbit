import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeUserAgent } from '../src/components/connection-journal/format.ts';
import { exportFileName } from '../src/lib/console/events.ts';

test('describeUserAgent: Safari by its version, others by their name', () => {
  const cases: Record<string, string | null> = {
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15': 'Safari 17 · macOS',
    'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0': 'Firefox 130 · Linux',
    'Version/17Safari/': 'Safari 17',
    'Version/1 Version/2 Safari/': 'Safari 1',
    'Version/1x\nVersion/2 Safari/': 'Safari 2',
    'Version/17\nSafari/': null,
    'Version/ Safari/': null,
    'Safari/ Version/1': null,
  };
  for (const [agent, text] of Object.entries(cases)) assert.equal(describeUserAgent(agent), text, agent);
});

test('exportFileName: the server name without other characters, and none of its own at the ends', () => {
  const part = (serverName: string) => exportFileName({ serverName, sid: 1, virtualServerName: '', categories: [], dropped: 0 }, 'txt').replace(/^ts6-events-|-vs1-\d{8}-\d{6}\.txt$/g, '');
  const cases = { ' My Server ': 'My_Server', '__a__b__': 'a__b', 'ä': 'server', '': 'server', '_': 'server', 'a _': 'a', '..': '..', '-_-': '-_-' };
  for (const [name, expected] of Object.entries(cases)) assert.equal(part(name), expected, name);
});

test('long texts are no work', () => {
  const t0 = performance.now();
  assert.equal(describeUserAgent(`Version/${'1'.repeat(200_000)}`), null);
  assert.match(exportFileName({ serverName: `a${'_'.repeat(200_000)}b`, sid: 1, virtualServerName: '', categories: [], dropped: 0 }, 'json'), /_b-vs1-/);
  assert.ok(performance.now() - t0 < 1000);
});
