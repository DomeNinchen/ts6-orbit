import { TSApiError } from '../middleware/error-handler.js';

/** First wait between two attempts; doubles each time, never above RETRY_MAX_WAIT_MS. */
export const RETRY_BASE_WAIT_MS = 2_000;
export const RETRY_MAX_WAIT_MS = 60_000;
/** TeamSpeak's "client is flooding": wait at least this long before the next attempt. */
export const RETRY_FLOOD_WAIT_MS = 5_000;

/** Node error codes of a request that never got a usable answer and may well get one a moment later. */
const TRANSIENT_NET = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'ERR_SOCKET_CONNECTION_TIMEOUT']);
/** Of these, the ones where the request never got as far as TeamSpeak. */
const NEVER_SENT = new Set(['ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'ERR_SOCKET_CONNECTION_TIMEOUT']);
/** HTTP answers that say "try again" rather than "this is wrong". */
const TRANSIENT_HTTP = new Set([408, 429, 502, 503, 504]);
const TS_FLOODING = 524;

/**
 * Whether a failed action may succeed when simply tried again: no connection, a timeout, a
 * busy upstream, TeamSpeak's command flood limit. Everything else - missing rights, a client or
 * channel that is not there, a bad parameter, 3329 (flood ban: another try only raises its
 * counter), a blocked URL, an unknown error - fails at once.
 */
export function isTransientError(err: unknown): boolean {
  if (err instanceof TSApiError) {
    if (err.code === TS_FLOODING) return true;
    // -1: WebQuery gave no TeamSpeak answer; transportCode says why (ERR_BAD_RESPONSE = HTTP 5xx).
    return err.code === -1 && !!err.transportCode && (TRANSIENT_NET.has(err.transportCode) || err.transportCode === 'ERR_BAD_RESPONSE');
  }
  const e = err as { isAxiosError?: boolean; code?: string; response?: { status?: number } };
  if (!e?.isAxiosError) return false;
  if (e.response) return TRANSIENT_HTTP.has(e.response.status ?? 0);
  return !!e.code && TRANSIENT_NET.has(e.code);
}

/** Whether a failed command may have been carried out all the same: TeamSpeak could have got it, only its answer is missing. */
export function answerLost(err: unknown): boolean {
  return err instanceof TSApiError && err.code === -1 && !NEVER_SENT.has(err.transportCode ?? '');
}

/**
 * TeamSpeak's answer that a command has nothing left to do, per command (measured on 6.0.0-beta15). On a repeated attempt it
 * counts as success (#701): an earlier one can have got through with only its answer lost. Left out on purpose: creating a
 * channel, banning, messages and pokes, whose answers do not say whether the first one arrived.
 */
const ALREADY_DONE: Record<string, (params: Record<string, any>) => number> = {
  servergroupaddclient: () => 2561, // duplicate entry
  servergroupdelclient: () => 2563, // empty result set
  clientmove: () => 770, // already member of channel
  clientkick: (p) => (String(p.reasonid) === '4' ? 770 : 512), // out of the channel: already there; off the server: nobody with that id
  channeldelete: () => 768, // invalid channelID
  bandel: () => 3328, // invalid ban id
};

export function isAlreadyDone(command: string, params: Record<string, any> | undefined, err: unknown): err is TSApiError {
  return err instanceof TSApiError && ALREADY_DONE[command.toLowerCase()]?.(params ?? {}) === err.code;
}

/** Wait before attempt `next` (2 = the first retry): 2 s, 4 s, 8 s ... up to 60 s; at least 5 s after a flood answer. */
export function retryWaitMs(next: number, err: unknown): number {
  const wait = Math.min(RETRY_BASE_WAIT_MS * 2 ** (next - 2), RETRY_MAX_WAIT_MS);
  return err instanceof TSApiError && err.code === TS_FLOODING ? Math.max(wait, RETRY_FLOOD_WAIT_MS) : wait;
}
