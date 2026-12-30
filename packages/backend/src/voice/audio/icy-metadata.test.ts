// The title of a radio stream, read from a real local listener that speaks HTTP like a station.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import net, { type AddressInfo } from 'node:net';
import { fetchIcyMetadata } from './icy-metadata.js';

/** Answers every path with the raw text `answers` has for it, and notes who asked for what. */
async function station(t: any, answers: Record<string, string>) {
  const asked: string[] = [];
  const server = net.createServer((socket) => {
    socket.on('error', () => undefined);
    socket.once('data', (request) => {
      const [, path] = request.toString().split(' ');
      asked.push(`${/^Host: (.*)$/im.exec(request.toString())![1].trim()} ${path}`);
      socket.end(answers[path] ?? 'HTTP/1.0 404 Not Found\r\n\r\n', 'latin1');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;

  // "radio.example" is a public station as far as the name goes, and its connections end up at the listener.
  // Every other host takes the normal way, with "intern.example" standing in the DNS with an internal address.
  const connect = net.connect;
  t.mock.method(net, 'connect', (options: any, cb: () => void) => connect(options.host === 'radio.example' ? { host: '127.0.0.1', port: options.port } : options, cb));
  t.mock.method(dns, 'lookup', (_name: string, options: any, cb: any) => (options.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)));
  return { port, asked };
}
const title = (text: string) => {
  const meta = `StreamTitle='${text}';`;
  return `ICY 200 OK\r\nicy-metaint: 4\r\n\r\nmp3!${String.fromCharCode(Math.ceil(meta.length / 16))}${meta.padEnd(Math.ceil(meta.length / 16) * 16, '\0')}`;
};
const to = (location: string) => `HTTP/1.0 302 Found\r\nLocation: ${location}\r\n\r\n`;

test('the title is read, also behind a redirect with or without a host', async (t) => {
  const answers: Record<string, string> = { '/live': title('Artist - Song'), '/relative': to('live'), '/rooted': to('/live') };
  const { port, asked } = await station(t, answers);
  answers['/absolute'] = to(`http://radio.example:${port}/live`);
  for (const path of ['/live', '/relative', '/rooted', '/absolute']) {
    assert.equal(await fetchIcyMetadata(`http://radio.example:${port}${path}`, 2000), 'Artist - Song', path);
  }
  assert.equal(asked.length, 7);
});

test('a redirect is held to the same addresses as the station itself', async (t) => {
  const answers: Record<string, string> = { '/live': title('inside') };
  const { port, asked } = await station(t, answers);
  for (const target of [`http://intern.example:${port}/live`, `http://127.0.0.1:${port}/live`, `http://localhost:${port}/live`, `//intern.example:${port}/live`, 'file:///etc/hostname', 'http://[broken']) {
    answers['/start'] = to(target);
    asked.length = 0;
    assert.equal(await fetchIcyMetadata(`http://radio.example:${port}/start`, 2000), null, target);
    assert.deepEqual(asked, ['radio.example /start'], target);
  }
});
