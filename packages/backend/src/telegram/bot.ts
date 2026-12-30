import type { TelegramBotStatus } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { mayRole } from '../utils/role-table.js';
import { recordChange } from '../utils/change-log.js';
import { TelegramApi, TelegramApiError, type TgMessage, type TgUpdate, type TgUser } from './api.js';
import { TelegramLinkCodes } from './link-codes.js';
import { getTelegramSettings, getTelegramToken } from './settings.js';
import { COMMAND_MENU, langOf, textsFor } from './texts.js';
import type { ChatContext, TelegramChat } from './chat.js';

// The Telegram bot (issue #506): long polling with getUpdates (his decision 2) - only outgoing requests
// to Telegram, no public endpoint. One loop, started at boot and after every settings change, stopped
// cleanly at shutdown. Only private chats are answered; group chats are ignored (decision 3).

/** getUpdates waits this long for news; the request itself may take a bit longer. */
const POLL_TIMEOUT_S = 25;
const POLL_REQUEST_TIMEOUT_MS = (POLL_TIMEOUT_S + 15) * 1000;
const BACKOFF_MIN_MS = 2_000;
const BACKOFF_MAX_MS = 60_000;
/** Messages older than this (the bot was down) are skipped: nobody waits for an answer that late. */
const MAX_MESSAGE_AGE_S = 5 * 60;
/** An unlinked chat gets "not linked" at most this often, so a stranger cannot make the bot spam. */
const UNLINKED_REPLY_INTERVAL_MS = 30_000;

/** The calls the update handling makes; a TelegramApi, or a fake in the tests. */
export interface TelegramCaller {
  call<T>(method: string, params?: Record<string, unknown>, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<T>;
}

interface Deps {
  prisma: PrismaClient;
  codes: TelegramLinkCodes;
  /** The conversation of a linked user (online list, actions); without it only linking works. */
  chat?: TelegramChat;
  /** Waits between retries; replaced in the tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const defaultSleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

/** "/start@MyBot CODE" -> { command: 'start', args: 'CODE' }; null for text that is no command. */
export function parseCommand(text: string | undefined): { command: string; args: string } | null {
  const m = text?.trim().match(/^\/([A-Za-z0-9_]{1,32})(?:@[A-Za-z0-9_]+)?(?:\s([\s\S]*))?$/);
  return m ? { command: m[1].toLowerCase(), args: (m[2] ?? '').trim() } : null;
}

function displayName(user: TgUser): string {
  return [user.first_name, user.last_name].filter(Boolean).join(' ').slice(0, 128) || String(user.id);
}

export class TelegramBot {
  private abort: AbortController | null = null;
  private loop: Promise<void> | null = null;
  private current: TelegramBotStatus = { state: 'off', botUsername: null, error: null };
  private unlinkedReplies = new Map<number, number>();
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(private readonly deps: Deps) {
    this.sleep = deps.sleep ?? defaultSleep;
  }

  status(): TelegramBotStatus {
    return { ...this.current };
  }

  /** Reads the settings and runs the loop if the bot is switched on and has a token. Never throws. */
  async start(): Promise<void> {
    await this.stop();
    let token: string | null = null;
    let apiBaseUrl = '';
    try {
      const settings = await getTelegramSettings(this.deps.prisma);
      if (!settings.enabled) return;
      apiBaseUrl = settings.apiBaseUrl;
      token = await getTelegramToken(this.deps.prisma);
    } catch (err: any) {
      this.current = { state: 'error', botUsername: null, error: `Settings could not be read: ${err?.message ?? err}` };
      return;
    }
    if (!token) {
      this.current = { state: 'error', botUsername: null, error: 'No bot token is stored (or it cannot be decrypted).' };
      return;
    }
    const api = new TelegramApi(apiBaseUrl, token);
    const abort = new AbortController();
    this.abort = abort;
    this.current = { state: 'starting', botUsername: null, error: null };
    this.loop = this.run(api, abort.signal).catch((err) => {
      console.error(`[Telegram] The bot stopped: ${err?.message ?? err}`);
      this.current = { ...this.current, state: 'error', error: String(err?.message ?? err) };
    });
  }

  /** Ends the loop (an open getUpdates is aborted) and waits until it is over. */
  async stop(): Promise<void> {
    this.abort?.abort();
    await this.loop;
    this.abort = null;
    this.loop = null;
    this.current = { state: 'off', botUsername: null, error: null };
  }

  private async run(api: TelegramCaller, signal: AbortSignal): Promise<void> {
    let backoff = BACKOFF_MIN_MS;
    let offset: number | undefined;
    let ready = false;
    while (!signal.aborted) {
      try {
        if (!ready) {
          const me = await api.call<{ username?: string }>('getMe', {}, { signal });
          // getUpdates does not work while a webhook is set (Bot API docs); a leftover one is removed.
          await api.call('deleteWebhook', {}, { signal });
          for (const lang of ['en', 'de'] as const) {
            await api.call('setMyCommands', { commands: COMMAND_MENU[lang], ...(lang === 'de' ? { language_code: 'de' } : {}) }, { signal })
              .catch((err) => console.warn(`[Telegram] Command menu not set: ${err?.message ?? err}`));
          }
          ready = true;
          this.current = { state: 'running', botUsername: me.username ?? null, error: null };
          console.log(`[Telegram] Bot @${me.username ?? '?'} is running`);
        }
        const updates = await api.call<TgUpdate[]>('getUpdates', {
          offset, timeout: POLL_TIMEOUT_S, allowed_updates: ['message', 'callback_query'],
        }, { signal, timeoutMs: POLL_REQUEST_TIMEOUT_MS });
        for (const update of updates) {
          // Confirmed with the next getUpdates (offset = last update_id + 1), whatever the handling did.
          offset = update.update_id + 1;
          try {
            await this.handleUpdate(api, update);
          } catch (err: any) {
            console.error(`[Telegram] Update ${update.update_id} failed: ${err?.message ?? err}`);
          }
        }
        backoff = BACKOFF_MIN_MS;
        if (this.current.state !== 'running') this.current = { ...this.current, state: 'running', error: null };
      } catch (err: any) {
        if (signal.aborted) return;
        const apiErr = err instanceof TelegramApiError ? err : null;
        // 401/404: the token is wrong or revoked - retrying cannot help until the admin enters a new one.
        if (apiErr && (apiErr.code === 401 || apiErr.code === 404)) {
          this.current = { state: 'error', botUsername: null, error: 'Telegram does not accept this bot token. Enter a valid token from BotFather.' };
          console.error('[Telegram] Telegram does not accept the bot token; the bot stays stopped until a new one is saved.');
          return;
        }
        const message = String(err?.message ?? err);
        this.current = { ...this.current, state: 'error', error: message };
        const wait = apiErr?.retryAfter != null ? apiErr.retryAfter * 1000 : backoff;
        console.warn(`[Telegram] ${message} - retrying in ${Math.round(wait / 1000)} s`);
        await this.sleep(wait, signal);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      }
    }
  }

  /** One update. Public for the tests. */
  async handleUpdate(api: TelegramCaller, update: TgUpdate): Promise<void> {
    const cb = update.callback_query;
    if (cb) {
      // Always answered, or the user's Telegram app keeps showing a spinner on the button.
      await api.call('answerCallbackQuery', { callback_query_id: cb.id });
      const ctx = await this.linkedContext(api, cb.from, cb.message);
      if (ctx && this.deps.chat) await this.deps.chat.button(ctx, String(cb.data ?? ''));
      return;
    }
    const msg = update.message;
    if (!msg?.from || msg.from.is_bot || msg.chat.type !== 'private') return;
    if (Date.now() / 1000 - msg.date > MAX_MESSAGE_AGE_S) return;
    await this.handleMessage(api, msg, msg.from);
  }

  private async handleMessage(api: TelegramCaller, msg: TgMessage, from: TgUser): Promise<void> {
    const { prisma } = this.deps;
    const telegramUserId = String(from.id);
    const cmd = parseCommand(msg.text);
    const link = await prisma.telegramLink.findUnique({ where: { telegramUserId }, include: { user: true } });
    const t = textsFor(langOf(link?.user.language, from.language_code));
    const reply = (text: string) => api.call('sendMessage', { chat_id: msg.chat.id, text });

    if (cmd?.command === 'start' && cmd.args) {
      const userId = this.deps.codes.consume(cmd.args, telegramUserId);
      if (userId === 'limited') return void await reply(t.linkLimited);
      if (userId === null) return void await reply(t.linkFailed);
      if (link && link.userId !== userId) return void await reply(t.alreadyLinkedOther);
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) return void await reply(t.linkFailed);
      const tt = textsFor(langOf(user.language, from.language_code));
      if (!user.enabled) return void await reply(tt.disabled);
      if (!mayRole(user.role, 'telegram.use')) return void await reply(tt.noPermission);
      // A user has one Telegram account: a new link replaces the old one.
      await prisma.$transaction([
        prisma.telegramLink.deleteMany({ where: { userId } }),
        prisma.telegramLink.create({ data: { userId, telegramUserId, telegramUsername: from.username ?? null, telegramName: displayName(from) } }),
      ]);
      this.logChange(user, 'POST', 'link', { telegramUserId, telegramUsername: from.username ?? null });
      return void await reply(tt.linked(user.username));
    }

    if (!link) {
      if (cmd?.command === 'help') return void await reply(t.help);
      // Strangers get the hint, but not more often than every UNLINKED_REPLY_INTERVAL_MS per chat.
      const now = Date.now();
      const last = this.unlinkedReplies.get(msg.chat.id) ?? 0;
      if (now - last < UNLINKED_REPLY_INTERVAL_MS) return;
      this.unlinkedReplies.set(msg.chat.id, now);
      if (this.unlinkedReplies.size > 5000) this.unlinkedReplies.clear();
      return void await reply(t.notLinked);
    }

    const user = link.user;
    if (cmd?.command === 'unlink') {
      await prisma.telegramLink.deleteMany({ where: { id: link.id } });
      this.logChange(user, 'DELETE', 'unlink', { telegramUserId });
      return void await reply(t.unlinked);
    }
    if (cmd?.command === 'help') return void await reply(t.help);
    // Checked on every message: a role or account change applies at once.
    if (!user.enabled) return void await reply(t.disabled);
    if (!mayRole(user.role, 'telegram.use')) return void await reply(t.noPermission);
    if (cmd?.command === 'start') return void await reply(t.greeting(user.username));
    const chat = this.deps.chat;
    if (chat) {
      const ctx = this.context(api, msg.chat.id, undefined, link, t);
      if (cmd ? await chat.command(ctx, cmd.command, cmd.args) : await chat.text(ctx, msg.text ?? '')) return;
    }
    await reply(t.unknownCommand);
  }

  /** A button press of a linked, enabled user with telegram.use in a private chat; null (ignored) otherwise. */
  private async linkedContext(api: TelegramCaller, from: TgUser, message: TgMessage | undefined): Promise<ChatContext | null> {
    if (!message || message.chat.type !== 'private' || from.is_bot) return null;
    const link = await this.deps.prisma.telegramLink.findUnique({ where: { telegramUserId: String(from.id) }, include: { user: true } });
    if (!link) return null;
    const t = textsFor(langOf(link.user.language, from.language_code));
    if (!link.user.enabled || !mayRole(link.user.role, 'telegram.use')) {
      await api.call('sendMessage', { chat_id: message.chat.id, text: link.user.enabled ? t.noPermission : t.disabled });
      return null;
    }
    return this.context(api, message.chat.id, message.message_id, link, t);
  }

  private context(
    api: TelegramCaller, chatId: number, messageId: number | undefined,
    link: { id: number; serverConfigId: number | null; sid: number | null; user: { id: number; username: string; role: string } },
    t: ReturnType<typeof textsFor>,
  ): ChatContext {
    return {
      api, chatId, messageId, t, linkId: link.id,
      user: { id: link.user.id, username: link.user.username, role: link.user.role },
      selected: { configId: link.serverConfigId, sid: link.sid },
    };
  }

  /** Changes made in the chat go into the change log like the web's, marked "via Telegram". */
  private logChange(user: { id: number; username: string; role: string }, method: 'POST' | 'DELETE', what: string, body: Record<string, unknown>): void {
    recordChange(this.deps.prisma, {
      createdAt: new Date(), userId: user.id, username: user.username, role: user.role, ip: null,
      method, area: 'telegram', routePattern: `telegram bot: ${what} (via Telegram)`,
      serverConfigId: null, virtualServerId: null, targetId: String(user.id),
      body: JSON.stringify({ ...body, via: 'telegram' }),
      status: 'ok', httpStatus: 200, errorMessage: null, durationMs: 0, loggedToTeamSpeak: false, changes: null,
    });
  }
}
