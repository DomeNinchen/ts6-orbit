import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { checkBans, toBan, type Ban, type ClientDbProfile, type StartBanWorker } from '@ts6/common';
import i18n from '@/lib/i18n';
import { useServerStore } from '@/stores/server.store';
import { bansQuery, useBans } from './use-bans';

const startBanWorker: StartBanWorker = (job, onAnswer, onError) => {
  const worker = new Worker(new URL('../workers/ban-check.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => onAnswer(e.data);
  worker.onerror = () => onError(new Error(i18n.t('errors.reason.banCheckFailed')));
  worker.postMessage(job);
  return () => worker.terminate();
};

const rulesOf = (list: unknown): Ban[] => (Array.isArray(list) ? list.map((row) => toBan(row)) : []);

/** What is known about one ban list so far. */
interface Checked {
  rules: Ban[];
  matches: WeakMap<ClientDbProfile, Ban[]>;
  unchecked: Ban[];
  untried: Ban[];
  error?: Error;
}

export interface BanCheck {
  /** The active ban rules that cover a profile; undefined while that is not known. */
  matchesOf: (profile: ClientDbProfile) => Ban[] | undefined;
  /** Rules left out because their pattern takes too long or too much memory. */
  unchecked: Ban[];
  /** How many more were not tried, because the ones before them took too long. */
  untried: number;
  /** Why nothing is known: the ban list could not be read, or the check did not start. */
  error?: Error | null;
}

/** Which of the server's ban rules cover the profiles (shares the Bans page's query). Give it a stable list. */
export function useBanCheck(profiles: ClientDbProfile[]): BanCheck {
  const { data, error } = useBans();
  const rules = useMemo(() => (data ? rulesOf(data) : undefined), [data]);
  const [checked, setChecked] = useState<Checked>();
  const running = useRef<{ rules: Ban[]; stop: () => void } | undefined>(undefined);

  useEffect(() => () => {
    running.current?.stop();
    running.current = undefined;
  }, []);

  useEffect(() => {
    // More profiles do not end a running check: this runs again when it is through, and then takes the new ones.
    if (!rules || running.current?.rules === rules) return;
    running.current?.stop();
    running.current = undefined;
    const known: Checked = checked?.rules === rules ? checked : { rules, matches: new WeakMap(), unchecked: [], untried: [] };
    const todo = profiles.filter((p) => !known.matches.has(p));
    if (known.error || (known === checked && todo.length === 0)) return;

    const { result, stop } = checkBans(rules.filter((r) => !known.unchecked.includes(r)), todo, startBanWorker);
    const run = { rules, stop };
    running.current = run;
    const show = (next: Checked) => {
      if (running.current !== run) return;
      running.current = undefined;
      setChecked(next);
    };
    void result.then(({ matches, unchecked: more, untried, error: failed }) => {
      if (failed) {
        show({ ...known, error: failed });
        return;
      }
      todo.forEach((p, i) => known.matches.set(p, matches[i]));
      const unchecked = [...known.unchecked, ...more];
      show({ ...known, unchecked, untried: [...new Set([...known.untried, ...untried])].filter((r) => !unchecked.includes(r)) });
    });
  }, [rules, profiles, checked]);

  return useMemo(() => ({
    matchesOf: (profile) => (data ? checked?.matches.get(profile) : undefined),
    unchecked: (data && checked?.unchecked) || [],
    untried: (data && checked?.untried.length) || 0,
    error: data ? checked?.error : error,
  }), [data, error, checked]);
}

/** Checks the profiles once against the ban list as it is now, for a file: it cannot be corrected later like the page. */
export function useFreshBanCheck() {
  const qc = useQueryClient();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return useCallback(
    async (profiles: ClientDbProfile[], signal: AbortSignal) => {
      const rules = rulesOf(await qc.fetchQuery({ ...bansQuery(c, s), staleTime: 0 }));
      signal.throwIfAborted();
      const { result, stop } = checkBans(rules, profiles, startBanWorker);
      signal.addEventListener('abort', stop);
      const checked = await result;
      if (checked.error) throw checked.error;
      return checked;
    },
    [qc, c, s],
  );
}
