import { TELEGRAM_DEFAULT_API_BASE, type TelegramSettings } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { decryptOrNull, encrypt } from '../utils/crypto.js';

// The Telegram bot's settings, app-wide in AppSetting. The token is stored encrypted (utils/crypto.ts),
// so a backup or a database copy holds it only in that form, and it never goes back to the browser.

const KEY_ENABLED = 'telegram_enabled';
const KEY_TOKEN = 'telegram_bot_token';
const KEY_API_BASE = 'telegram_api_base_url';

/** http(s) only, no credentials, no query or fragment: the token is appended as /bot<token>/<method>. */
export function normalizeApiBaseUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '') return TELEGRAM_DEFAULT_API_BASE;
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return url.toString().replace(/(?<!\/)\/+$/, '');
}

/** A token as BotFather gives it: "<bot id>:<secret>". Checked loosely - Telegram itself decides. */
export function isPlausibleToken(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,20}:[A-Za-z0-9_-]{20,100}$/.test(value.trim());
}

export async function getTelegramSettings(prisma: PrismaClient): Promise<TelegramSettings> {
  const rows = await prisma.appSetting.findMany({ where: { key: { in: [KEY_ENABLED, KEY_TOKEN, KEY_API_BASE] } } });
  const stored = new Map(rows.map((r) => [r.key, r.value]));
  return {
    enabled: stored.get(KEY_ENABLED) === 'true',
    tokenSet: stored.has(KEY_TOKEN),
    apiBaseUrl: normalizeApiBaseUrl(stored.get(KEY_API_BASE) ?? '') ?? TELEGRAM_DEFAULT_API_BASE,
  };
}

/** The decrypted token, null when none is stored or it cannot be decrypted (logged once by decryptOrNull). */
export async function getTelegramToken(prisma: PrismaClient): Promise<string | null> {
  const row = await prisma.appSetting.findUnique({ where: { key: KEY_TOKEN } });
  if (!row) return null;
  return decryptOrNull(row.value, 'The Telegram bot token', 'Enter the token again under Settings -> Telegram.');
}

/** token: a new one, null removes it, undefined keeps what is stored. */
export async function setTelegramSettings(
  prisma: PrismaClient,
  values: { enabled: boolean; apiBaseUrl: string; token?: string | null },
): Promise<void> {
  const ops = [
    prisma.appSetting.upsert({ where: { key: KEY_ENABLED }, create: { key: KEY_ENABLED, value: String(values.enabled) }, update: { value: String(values.enabled) } }),
    prisma.appSetting.upsert({ where: { key: KEY_API_BASE }, create: { key: KEY_API_BASE, value: values.apiBaseUrl }, update: { value: values.apiBaseUrl } }),
  ];
  if (values.token === null) ops.push(prisma.appSetting.deleteMany({ where: { key: KEY_TOKEN } }) as any);
  else if (values.token !== undefined) {
    const value = encrypt(values.token.trim());
    ops.push(prisma.appSetting.upsert({ where: { key: KEY_TOKEN }, create: { key: KEY_TOKEN, value }, update: { value } }));
  }
  await prisma.$transaction(ops);
}
