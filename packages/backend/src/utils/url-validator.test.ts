import { test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import { isPrivateIP, ssrfSafeAxiosOptions, validateUrl } from './url-validator.js';

// Nothing listens there: a request that took the proxy of the environment would fail.
process.env.HTTP_PROXY = 'http://127.0.0.1:9';

test('isPrivateIP: internal addresses in every spelling are private', () => {
  for (const ip of [
    '127.0.0.1', '10.1.2.3', '172.18.0.5', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '224.0.0.1', '255.255.255.255', '::1', '[::1]', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '[::ffff:7f00:1]',
  ]) assert.equal(isPrivateIP(ip), true, ip);
});

test('isPrivateIP: public addresses and hostnames are not', () => {
  // A hostname that merely starts like an IPv6 prefix used to count as private
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', 'fdroid.org', 'fc-koeln.de', 'example.com']) {
    assert.equal(isPrivateIP(ip), false, ip);
  }
});

test('validateUrl: every address of a name has to be public, and the name has to resolve', async (t) => {
  const names: Record<string, string[]> = {
    'public.example': ['93.184.215.14', '2606:4700:4700::1111'], 'mixed.example': ['93.184.215.14', '10.0.0.5'],
    'metadata.example': ['fd00:ec2::254'], 'empty.example': [],
  };
  t.mock.method(dns.promises, 'lookup', async (name: string) => {
    if (!names[name]) throw new Error(`getaddrinfo ENOTFOUND ${name}`);
    return names[name].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  });
  const error = async (name: string) => (await validateUrl(`https://${name}/x`)).error;
  assert.equal(await error('public.example'), undefined);
  assert.match((await error('mixed.example'))!, /private IP \(10\.0\.0\.5\)/);
  assert.match((await error('metadata.example'))!, /private IP|metadata/);
  for (const name of ['empty.example', 'gone.example']) assert.match((await error(name))!, /could not be resolved/, name);
});

/** A server that redirects every request to `to` with a 307 (method and body kept). */
async function redirector(to: (port: number) => string): Promise<{ url: string; close: () => void; targetHits: () => number }> {
  let hits = 0;
  const target = http.createServer((_req, res) => { hits++; res.end('internal'); });
  await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
  const targetPort = (target.address() as AddressInfo).port;
  const front = http.createServer((_req, res) => { res.writeHead(307, { location: to(targetPort) }); res.end(); });
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(front.address() as AddressInfo).port}/`,
    close: () => { front.close(); target.close(); },
    targetHits: () => hits,
  };
}

test('a redirect to an internal address literal is not followed', async () => {
  const s = await redirector((port) => `http://127.0.0.1:${port}/source`);
  try {
    await assert.rejects(axios.post(s.url, { source: 'x' }, { ...ssrfSafeAxiosOptions, timeout: 5000 }), /blocked/);
    assert.equal(s.targetHits(), 0);
    // Control: without the options the same redirect does reach the internal server
    await axios.post(s.url, { source: 'x' }, { proxy: false, timeout: 5000 });
    assert.equal(s.targetHits(), 1);
  } finally { s.close(); }
});

test('a redirect to a name that resolves internally is not followed', async () => {
  const s = await redirector((port) => `http://localhost:${port}/source`);
  try {
    await assert.rejects(axios.get(s.url, { ...ssrfSafeAxiosOptions, timeout: 5000 }), /private IP/);
    assert.equal(s.targetHits(), 0);
  } finally { s.close(); }
});
