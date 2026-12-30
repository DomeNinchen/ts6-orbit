// The few Telegram Bot API methods the bot needs, called with plain fetch (his decision 7: no library).
// The token is part of the URL path (https://api.telegram.org/bot<token>/method), so the URL is never
// logged or put into an error: every error here names the method only.

/** An answer with ok=false, or a failed request. `code` is Telegram's error_code (0 when there was no answer). */
export class TelegramApiError extends Error {
  constructor(
    public readonly method: string,
    public readonly code: number,
    description: string,
    /** Seconds to wait after a 429 (parameters.retry_after). */
    public readonly retryAfter: number | null = null,
  ) {
    super(`Telegram ${method}: ${description}`);
  }
}

export interface TgUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface TgChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
}

export interface TgMessage {
  message_id: number;
  date: number;
  chat: TgChat;
  from?: TgUser;
  text?: string;
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export class TelegramApi {
  /** `base` as normalizeApiBaseUrl() gives it, without a slash at the end. */
  constructor(private readonly base: string, private readonly token: string) {}

  /** Calls a method with a JSON body; the result on ok=true, TelegramApiError otherwise. */
  async call<T>(method: string, params: Record<string, unknown> = {}, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await fetch(`${this.base}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal,
      });
    } catch (err: any) {
      if (opts.signal?.aborted) throw err;
      // fetch's own message is generic ("fetch failed"); the cause names the network problem, never the path.
      const why = timeout.aborted ? 'no answer in time' : String(err?.cause?.code ?? err?.cause?.message ?? err?.message ?? 'request failed');
      throw new TelegramApiError(method, 0, this.scrub(why));
    }
    let body: any;
    try {
      body = await res.json();
    } catch {
      throw new TelegramApiError(method, res.status, `unreadable answer (HTTP ${res.status})`);
    }
    if (body?.ok === true) return body.result as T;
    const retryAfter = Number(body?.parameters?.retry_after);
    throw new TelegramApiError(
      method,
      Number(body?.error_code) || res.status,
      this.scrub(String(body?.description ?? `HTTP ${res.status}`)),
      Number.isFinite(retryAfter) ? retryAfter : null,
    );
  }

  /** Whatever comes back from outside is checked for the token before it reaches a log or the admin. */
  private scrub(text: string): string {
    return this.token ? text.split(this.token).join('<token>') : text;
  }
}
