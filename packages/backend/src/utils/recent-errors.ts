import { isIP } from 'node:net';
import { format } from 'node:util';
import { MASKED_VALUE, type RecentError } from '@ts6/common';
import { logLine } from './log-line.js';
import { maskSecretsInLine } from './mask-secrets.js';

// The backend's last warnings and errors, for the connection diagnosis report. In memory only: empty after a restart.

const KEEP = 50;
const REPORTED = 20;
/** Longest text kept, and the much shorter one reported: the cut is made after masking, so it can never leave half a secret. */
const MAX_RAW = 4_000;
const MAX_TEXT = 300;
/** Below this a "secret" is a syllable: masking it would garble every line and give it away. */
const MIN_SECRET = 4;

const entries: RecentError[] = [];
const secrets = new Set<string>();

/** Remembers a plaintext credential the process handles, so that no report ever contains it. */
export function rememberSecret(value: string | undefined): void {
  if (value && value.length >= MIN_SECRET) secrets.add(value);
}

function record(level: RecentError['level'], args: unknown[]): void {
  // The message of an Error, not its stack.
  const text = format(...args.map((a) => (a instanceof Error ? a.message : a))).slice(0, MAX_RAW);
  // A repeated line counts up instead of pushing the others out: a server that is down logs the same one every few seconds.
  const seen = entries.findIndex((e) => e.text === text && e.level === level);
  const count = seen >= 0 ? entries.splice(seen, 1)[0].count + 1 : 1;
  entries.push({ at: new Date().toISOString(), level, text, count });
  if (entries.length > KEEP) entries.shift();
}

/** Keeps a copy of everything console.warn and console.error print from now on. */
export function captureConsole(): void {
  for (const level of ['warn', 'error'] as const) {
    const print = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      print(...args);
      record(level, args);
    };
  }
}

/** Credentials by their shape, for those that never pass through crypto.ts. */
const SHAPES: [RegExp, string][] = [
  [/\/\/[^\s/@]+@/g, `//${MASKED_VALUE}@`], // https://user:password@host
  [/\?[^\s"'<>]+/g, `?${MASKED_VALUE}`], // the query of an address
  [/\b(Bearer|Basic)\s+\S+/gi, `$1 ${MASKED_VALUE}`],
  [/((?:api[-_ ]?key|passwor[dt]|passwd|secret|token|authorization|cookie)["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, `$1${MASKED_VALUE}`],
  [/(?<!\d)\d{6,20}:[\w-]{20,}/g, MASKED_VALUE], // a Telegram bot token, also behind the "bot" of its address
  [/(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{20,}={1,2}/g, MASKED_VALUE], // base64: keys, client UIDs
  [/(?<![\w-])(?=[\w-]*\d)[\w-]{28,}/g, MASKED_VALUE], // any other long random string; no "/", so that file paths stay readable
];

function maskAddresses(text: string, keep: string): string {
  const mask = (ip: string) => (ip === keep || ip === '::1' || ip.startsWith('127.') ? ip : '[IP]');
  return text
    .replace(/::ffff:(?=\d+\.)/gi, '') // an IPv4 address the way a dual-stack socket names it
    .replace(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.]*\d)/g, (ip) => (isIP(ip) ? mask(ip) : ip))
    .replace(/(?<![\w:])[\da-f]*:[\da-f:]*:[\da-f:]*/gi, (token) => {
      const ip = isIP(token) ? token : token.replace(/:$/, '');
      return isIP(ip) ? mask(ip) + token.slice(ip.length) : token;
    });
}

export function cleanText(text: string, keepHost: string): string {
  let out = text;
  // Longest first: a secret that is part of another one must not break it up.
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.replaceAll(s, MASKED_VALUE);
  out = maskSecretsInLine(out);
  for (const [shape, by] of SHAPES) out = out.replace(shape, by);
  return logLine(maskAddresses(out, keepHost)).slice(0, MAX_TEXT);
}

/** The newest warnings and errors, newest first, without secrets and without any IP address but `host`. */
export function recentErrors(host: string): RecentError[] {
  return entries.slice(-REPORTED).reverse().map((e) => ({ ...e, text: cleanText(e.text, host) }));
}
