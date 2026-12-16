/** Letters and digits without the look-alikes I, O, l, 0 and 1, so a password read out or typed off a screen survives. */
export const RANDOM_PASSWORD_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

// Browsers and Node both have Web Crypto on globalThis; common compiles against plain ES2022 without their typings.
const webCrypto = (globalThis as unknown as { crypto: { getRandomValues<T extends Uint32Array>(array: T): T } }).crypto;

/**
 * A random password from the CSPRNG (Web Crypto). Values above the largest multiple of the alphabet size
 * are drawn again, so every character is equally likely (a plain modulo would favour the first few).
 */
export function randomPassword(length = 10): string {
  const n = RANDOM_PASSWORD_CHARS.length;
  const limit = 2 ** 32 - (2 ** 32 % n);
  const buf = new Uint32Array(1);
  let out = '';
  while (out.length < length) {
    const v = webCrypto.getRandomValues(buf)[0];
    if (v < limit) out += RANDOM_PASSWORD_CHARS[v % n];
  }
  return out;
}
