import { create } from 'zustand';

let bootId: string | undefined;

/**
 * Asks the backend's health check (open to everyone, banned addresses included). 'restarted' when
 * another backend process answers than the last time; an answer without a boot id (an older
 * backend, a proxy's page) leaves nothing to compare and counts as the same one.
 */
export async function checkBackend(): Promise<'same' | 'restarted' | 'down'> {
  try {
    const res = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return 'down';
    const known = bootId;
    bootId = (await res.json().catch(() => null))?.bootId ?? known;
    return known && bootId !== known ? 'restarted' : 'same';
  } catch {
    return 'down';
  }
}

interface RestartStore {
  /** The backend did not answer: shown as RestartNotice until it does again. */
  down: boolean;
  /** Counts restarts that were over before the backend was found `down`: the page still shows what was loaded before. */
  restarts: number;
  /** The server hands out a newer page than the one this tab runs: shown as NewVersionBanner. */
  newVersion: boolean;
  /** A request got no answer or a proxy's 502/503/504 - only a failed health check makes that `down`. */
  suspect: () => Promise<void>;
}

let checking = false;

export const useRestartStore = create<RestartStore>((set, get) => ({
  down: false,
  restarts: 0,
  newVersion: false,
  suspect: async () => {
    if (get().down || checking) return;
    checking = true;
    const state = await checkBackend();
    checking = false;
    if (state === 'down') set({ down: true });
    if (state === 'restarted') set({ restarts: get().restarts + 1 });
  },
}));
