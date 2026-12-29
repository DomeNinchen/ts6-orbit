import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorReason } from '@/lib/ts-errors';
import { portalHttp } from './portal-api';
import { usePortalErrorText } from './ui';

// What the portal pages share that keep themselves up to date (tickets, reports, warnings).

const REFRESH_MS = 30_000;

/** The real reason where the backend names one; without a code it is about the portal itself. */
export function useReason() {
  const { t } = useTranslation();
  const errorText = usePortalErrorText();
  return (err: any): string => (err?.response?.data?.code ? errorReason(err, t) : errorText(err, 'feature'));
}

/** Reads now and every 30 seconds. `error` only while there is nothing to show, or what was shown is gone. */
export function useLive<T>(url: string) {
  const reason = useReason();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only the newest request counts: an older one may arrive later.
  const turn = useRef(0);
  const load = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const next = (await portalHttp.get(url)).data as T;
      if (mine === turn.current) { setData(next); setError(null); }
    } catch (err: any) {
      if (mine !== turn.current) return;
      if (err?.response?.status === 404) setData(null);
      setError(reason(err));
    }
  }, [url]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    void load();
    const timer = setInterval(() => { void load(); }, REFRESH_MS);
    return () => { clearInterval(timer); turn.current++; };
  }, [load]);
  return { data, error: data ? null : error, load };
}

export const useDate = () => {
  const { i18n } = useTranslation();
  return (iso: string) => new Date(iso).toLocaleString(i18n.language, { dateStyle: 'medium', timeStyle: 'short' });
};
