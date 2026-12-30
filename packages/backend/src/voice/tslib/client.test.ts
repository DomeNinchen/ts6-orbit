import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { PacketType, Ts3Client, VERSION_SIGNS } from './client.js';
import { deriveKeyNonce, eaxEncrypt, MAC_LEN } from './crypto.js';

// TeamSpeak's public Ed25519 key for client version signs; a sign covers platform + version.
const TS_VERSION_KEY = crypto.createPublicKey({
  key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from('UrN1jX0dBE1vulTNLCoYwrVpfITyo+NBuq/twbf9hLw=', 'base64')]),
  format: 'der',
  type: 'spki',
});

test('every version sign is a valid TeamSpeak signature for its platform', () => {
  for (const [platform, { version, sign }] of Object.entries(VERSION_SIGNS)) {
    const ok = crypto.verify(null, Buffer.from(platform + version), TS_VERSION_KEY, Buffer.from(sign, 'base64'));
    assert.ok(ok, `${platform} ${version}`);
  }
});

test('a sign does not validate for the other platform', () => {
  const { version, sign } = VERSION_SIGNS.Linux;
  assert.equal(crypto.verify(null, Buffer.from('Windows' + version), TS_VERSION_KEY, Buffer.from(sign, 'base64')), false);
});

// The server numbers its packets with 16 bits and counts in the key how often the number started again.
test('incoming packets are still read after their number has started again, late and lost ones included', () => {
  const client = new Ts3Client() as any;
  const iv = crypto.randomBytes(64);
  Object.assign(client, { ivStruct: iv, cryptoInitComplete: true });
  const heard: string[] = [];
  client.on('voice', (data: Buffer) => heard.push(data.toString()));
  /** The server's nth voice packet, counted from 0. */
  const receive = (nth: number) => {
    const header = Buffer.from([(nth >> 8) & 0xff, nth & 0xff, PacketType.Voice]);
    const { key, nonce } = deriveKeyNonce(true, nth & 0xffff, Math.floor(nth / 0x10000), PacketType.Voice, iv);
    const { ciphertext, mac } = eaxEncrypt(key, nonce, header, Buffer.from(String(nth)), MAC_LEN);
    client.handleIncomingPacket(Buffer.concat([mac, header, ciphertext]));
    return heard.at(-1) === String(nth);
  };
  const missed: number[] = [];
  for (let nth = 0; nth < 3 * 0x10000; nth += 970) if (!receive(nth)) missed.push(nth);
  assert.deepEqual(missed, []);

  // Around the third start: out of order, and with a gap across it.
  for (const nth of [0x30000 - 3, 0x30000 + 1, 0x30000 - 2, 0x30000, 0x30000 - 1, 0x30000 + 2, 0x36000, 0x3d000, 0x40000 + 900, 0x40000 - 5]) assert.ok(receive(nth), String(nth - 0x30000));

  // Packets nobody can read do not move the count.
  for (const high of [0x70, 0xe0]) client.handleIncomingPacket(Buffer.concat([Buffer.alloc(MAC_LEN), Buffer.from([high, 0, PacketType.Voice]), Buffer.from('noise')]));
  assert.ok(receive(0x40000 + 901));
});

test('a command the server sends again is handled once, and one that overtook another waits for it', () => {
  const client = new Ts3Client() as any;
  const handled: string[] = [];
  client.on('command', (command: any) => handled.push(command.name));
  const arrives = (nth: number, name: string) => client.queueCommand(PacketType.Command, nth, Buffer.from(name), 0);
  arrives(0, 'a');
  arrives(0, 'a');
  arrives(3, 'd');
  arrives(2, 'c');
  arrives(3, 'd');
  assert.deepEqual(handled, ['a']);
  arrives(1, 'b');
  arrives(2, 'c');
  assert.deepEqual(handled, ['a', 'b', 'c', 'd']);
});
