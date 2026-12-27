/** Waiting keys kept at most; a run with a new key beyond that goes on without waiting. */
export const DEBOUNCE_MAX_KEYS = 10_000;

export type DebounceResult =
  /** No other run with the key came during the wait: this one goes on, as the last of `count`. */
  | { outcome: 'last'; count: number }
  /** A later run with the key came: this one ends at once, the later one waits afresh. */
  | { outcome: 'merged'; count: number }
  /** Too many keys waiting: goes on at once. */
  | { outcome: 'full'; count: 1 };

/**
 * Trailing debounce for the Debounce flow node, in memory (a backend restart ends the waits).
 * One waiting run per key; a new one with the same key takes over its count and ends it.
 */
export class Debouncer {
  private readonly waiting = new Map<string, { count: number; merge: () => void }>();

  /** An aborted signal ends the wait at once and forgets the key; the caller sees to it that the run does not go on. */
  wait(key: string, ms: number, signal?: AbortSignal): Promise<DebounceResult> {
    if (signal?.aborted) return Promise.resolve({ outcome: 'full', count: 1 });
    const prev = this.waiting.get(key);
    if (!prev && this.waiting.size >= DEBOUNCE_MAX_KEYS) return Promise.resolve({ outcome: 'full', count: 1 });
    const count = (prev?.count ?? 0) + 1;
    prev?.merge();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        if (this.waiting.get(key) === entry) this.waiting.delete(key);
        resolve({ outcome: 'last', count });
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done);
      const entry = { count, merge: () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve({ outcome: 'merged', count }); } };
      this.waiting.set(key, entry);
    });
  }

  get size(): number { return this.waiting.size; }
}
