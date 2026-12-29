import { AppError } from '../middleware/error-handler.js';

/**
 * "At most N requests in X minutes" per bot and TeamSpeak client (#704). In memory: a restart starts over.
 * A request counts from the moment it is made, so several at once cannot slip through while they load; one
 * that is refused or fails is taken back.
 */
export class RequestLimiter {
  private made = new Map<string, { at: number }[]>();

  /** Counts a request, or refuses it; the returned function takes it back. */
  take(key: string, max: number, minutes: number, now = Date.now()): () => void {
    const windowMs = minutes * 60_000;
    const recent = (this.made.get(key) ?? []).filter((r) => now - r.at < windowMs);
    if (recent.length >= max) {
      this.made.set(key, recent);
      const waitMin = Math.max(1, Math.ceil((recent[recent.length - max].at + windowMs - now) / 60_000));
      throw new AppError(429, `Request limit reached: at most ${max} in ${minutes} min on this bot. Next one possible in ${waitMin} min.`, String(waitMin), 'REQUEST_LIMIT');
    }
    const request = { at: now };
    recent.push(request);
    this.made.set(key, recent);
    if (this.made.size > 10_000) for (const [k, v] of this.made) if (v.every((r) => now - r.at >= 86_400_000)) this.made.delete(k);
    return () => {
      const list = this.made.get(key);
      const i = list?.indexOf(request) ?? -1;
      if (i >= 0) list!.splice(i, 1);
    };
  }
}
