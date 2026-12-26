/** The Telegram bot (issue #506): a small remote control in a private Telegram chat. */

import type { UserAvatarRef } from './auth.js';

export const TELEGRAM_DEFAULT_API_BASE = 'https://api.telegram.org';
/** A link code is valid this long, once. */
export const TELEGRAM_LINK_CODE_TTL_MS = 10 * 60_000;
export const TELEGRAM_LINK_CODE_LENGTH = 8;

export type TelegramBotState = 'off' | 'starting' | 'running' | 'error';

/** The admin's settings. The token itself never comes back, only whether one is stored. */
export interface TelegramSettings {
  enabled: boolean;
  tokenSet: boolean;
  apiBaseUrl: string;
}

/** What an admin saves. token: a new token, null removes it, undefined keeps the stored one. */
export interface TelegramSettingsInput {
  enabled: boolean;
  apiBaseUrl: string;
  token?: string | null;
}

export interface TelegramBotStatus {
  state: TelegramBotState;
  /** The bot's @username once Telegram accepted the token. */
  botUsername: string | null;
  /** Why it is not running (never contains the token). */
  error: string | null;
}

export interface TelegramLinkInfo {
  userId: number;
  username: string;
  userAvatar?: UserAvatarRef;
  telegramUsername: string | null;
  telegramName: string;
  createdAt: string;
}

/** The signed-in user's own view. */
export interface TelegramMe {
  /** The bot is switched on and running. */
  available: boolean;
  /** The user's role holds telegram.use. */
  mayUse: boolean;
  botUsername: string | null;
  link: Omit<TelegramLinkInfo, 'userId' | 'username'> | null;
}

export interface TelegramLinkCode {
  code: string;
  expiresAt: string;
  /** t.me link that sends the code to the bot, null while the bot's name is unknown. */
  deepLink: string | null;
}
