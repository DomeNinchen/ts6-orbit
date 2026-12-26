import { useEffect, useState } from 'react';
import { useLocation } from 'react-router';
import { isPublicPagePath } from '@/lib/public-page';
import { useTranslation } from 'react-i18next';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Loader2, RefreshCw, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useAuthStore } from '@/stores/auth.store';
import { checkBackend, useRestartStore } from '@/stores/restart.store';

const CHECK_MS = 15_000;
const POLL_MS = 2000;

/** Reads everything again except a flow that is already open: its editor would put the stored one over unsaved changes. */
const refreshAll = (qc: QueryClient) => qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'bot' || q.state.data === undefined });

/**
 * Whether the page this tab runs is still the one the server hands out: 'changed' after an
 * update rebuilt the frontend (its index.html names other script files), 'foreign' when
 * something else answers in its place (a proxy's login or error page), 'down' while the
 * page itself cannot be fetched yet.
 */
async function frontendState(): Promise<'same' | 'changed' | 'foreign' | 'down'> {
  const src = document.querySelector('script[type="module"][src]')?.getAttribute('src');
  try {
    const res = await fetch('/', { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return 'down';
    const html = await res.text();
    if (src && html.includes(src)) return 'same';
    return html.includes('/theme-init.js') ? 'changed' : 'foreign'; // a script only our own index.html loads
  } catch {
    return 'down';
  }
}

/**
 * Notices a restart or an update of the manager, also on a page that asks nothing by itself:
 * the overlay while nobody answers, fresh data after a restart that was over sooner, and
 * NewVersionBanner when a new frontend turned up without the overlay.
 */
export function RestartNotice() {
  const { pathname } = useLocation();
  // The public pages (widget, server page) may be iframes on someone else's site; they retry by themselves.
  if (isPublicPagePath(pathname)) return null;
  return <RestartWatch />;
}

function RestartWatch() {
  const qc = useQueryClient();
  const down = useRestartStore((s) => s.down);
  const restarts = useRestartStore((s) => s.restarts);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated());

  useEffect(() => {
    if (restarts) void refreshAll(qc);
  }, [restarts, qc]);

  useEffect(() => {
    let busy = false;
    const check = async () => {
      if (busy || document.visibilityState !== 'visible') return;
      busy = true;
      await useRestartStore.getState().suspect();
      const now = useRestartStore.getState();
      if (!now.down && !now.newVersion && (await frontendState()) === 'changed') useRestartStore.setState({ newVersion: true });
      setTimeout(() => { busy = false; }, 1000); // a tab that comes back fires both events below: one check
    };
    void check();
    const timer = setInterval(check, CHECK_MS);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
    };
  }, []);

  return (
    <>
      {/* Signed in, the layout shows it with its other banners */}
      {!isAuthenticated && <div className="fixed inset-x-0 top-0 z-40 bg-background"><NewVersionBanner /></div>}
      {down && <RestartOverlay />}
    </>
  );
}

/** Offers the reload a new frontend needs. Never by itself: something may be typed into the page. */
export function NewVersionBanner() {
  const { t } = useTranslation();
  const newVersion = useRestartStore((s) => s.newVersion);
  const [dismissed, setDismissed] = useState(false);

  return (
    <div role="status">
      {newVersion && !dismissed && (
        <div className="flex items-center justify-between gap-3 border-b border-border bg-primary/10 px-4 py-2 text-xs">
          <div className="flex items-center gap-2">
            <RefreshCw className="h-3.5 w-3.5 text-primary shrink-0" />
            <span>{t('components.newVersionBanner.message')}</span>
            <Button size="sm" className="h-6 px-2 text-xs" onClick={() => window.location.reload()}>
              {t('components.newVersionBanner.reload')}
            </Button>
          </div>
          <button onClick={() => setDismissed(true)} className="p-1 hover:bg-muted rounded-sm shrink-0" title={t('components.updateBanner.postpone')}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Covers the page while the manager does not answer - mostly the few seconds in which an
 * update or a restart replaces the containers - and carries on by itself afterwards: a
 * reload when the update brought a new frontend, otherwise only fresh data, so nothing
 * typed into the page is lost.
 */
function RestartOverlay() {
  const { t } = useTranslation();
  const qc = useQueryClient();

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      const state = (await checkBackend()) === 'down' ? 'down' : await frontendState();
      if (!active) return;
      if (state === 'changed' || state === 'foreign') return window.location.reload();
      if (state === 'same') {
        useRestartStore.setState({ down: false });
        void refreshAll(qc);
        return;
      }
      timer = setTimeout(tick, POLL_MS);
    };
    timer = setTimeout(tick, POLL_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [qc]);

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-background/80 p-4 backdrop-blur-sm">
      <div role="status" aria-live="polite" className="flex max-w-sm items-start gap-3 rounded-md border border-border bg-card p-4 text-card-foreground shadow-lg">
        <Loader2 className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-primary" />
        <div className="space-y-1">
          <p className="text-sm font-medium">{t('components.restartNotice.title')}</p>
          <p className="text-xs text-muted-foreground">{t('components.restartNotice.message')}</p>
        </div>
      </div>
    </div>
  );
}
