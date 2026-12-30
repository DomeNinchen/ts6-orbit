import { Suspense, useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { BrowserRouter, Navigate, NavLink, Route, Routes, useLocation } from 'react-router';
import { useTranslation } from 'react-i18next';
import { Loader2, LogOut, MessageSquareText, ShieldCheck, UserRound } from 'lucide-react';
import type { PortalFeatureId, PortalProfile, PortalServerEntry } from '@ts6/common';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { portalApi, portalSession, writeTokens } from './portal-api';
import { PORTAL_FEATURE_VIEWS, portalPath } from './features';
import { PortalSessionContext } from './session';
import { PortalFooter, PortalLoading, PortalMessage, usePortalErrorText } from './ui';

// The self-service portal for TeamSpeak users (roadmap #28/#29), loaded on /portal instead of the admin
// interface (main.tsx) - none of the admin pages, stores or layout come with it. Signed out, every portal
// address shows the sign-in; signed in, the same address shows its function, so a link survives the
// sign-in (stage 2, his decision 2).

function Shell({ serverName, onLogout, nav, footer, children }: {
  serverName?: string;
  onLogout?: () => void;
  nav?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex min-h-screen flex-col bg-background">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-2xl items-center justify-between gap-3 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <UserRound className="h-5 w-5 shrink-0 text-primary" aria-hidden />
            <div className="min-w-0">
              <p className="truncate font-semibold leading-tight text-foreground">{t('portal.title')}</p>
              {serverName && <p className="truncate text-xs text-muted-foreground">{serverName}</p>}
            </div>
          </div>
          {onLogout && (
            <Button variant="ghost" size="sm" onClick={onLogout}>
              <LogOut className="mr-1.5 h-4 w-4" aria-hidden />{t('portal.signOut')}
            </Button>
          )}
        </div>
        {nav}
      </header>
      <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-6">{children}</main>
      {footer}
    </div>
  );
}

/** The functions as tabs under the header (his decision 2); on a phone the row scrolls sideways. */
function PortalNav({ features }: { features: PortalFeatureId[] }) {
  const { t } = useTranslation();
  return (
    <nav aria-label={t('portal.nav.label')}>
      <div className="mx-auto flex max-w-2xl gap-1 overflow-x-auto px-4">
        {features.map((id) => {
          const view = PORTAL_FEATURE_VIEWS[id];
          const Icon = view.icon;
          return (
            <NavLink
              key={id}
              to={portalPath(id)}
              end={view.path === ''}
              className={({ isActive }) => cn(
                'flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-sm transition-colors',
                isActive ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              <Icon className="h-4 w-4" aria-hidden />{t(`portal.features.${id}.name`)}
            </NavLink>
          );
        })}
      </div>
    </nav>
  );
}

function SignedIn() {
  const { t } = useTranslation();
  const errorText = usePortalErrorText();
  const [profile, setProfile] = useState<PortalProfile | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    portalApi.me().then((p) => { setProfile(p); setError(null); }).catch((err) => setError(errorText(err)));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  // Only functions this build has a page for: a tab kept open across an update may hear of a newer one.
  const features = (profile?.features ?? []).filter((id) => id in PORTAL_FEATURE_VIEWS);

  return (
    <Shell
      serverName={profile?.serverName}
      onLogout={() => { void portalApi.logout(); }}
      nav={profile && !error ? <PortalNav features={features} /> : null}
      footer={<PortalFooter privacyUrl={profile?.privacyUrl} imprintUrl={profile?.imprintUrl} />}
    >
      {error ? <PortalMessage>{error}</PortalMessage> : !profile ? <PortalLoading /> : (
        <PortalSessionContext.Provider value={{ profile, reload: load }}>
          <Suspense fallback={<PortalLoading />}>
            <Routes>
              {features.map((id) => {
                const { Page, path } = PORTAL_FEATURE_VIEWS[id];
                // A function below /portal owns its sub-pages too (/portal/<function>/...); the profile is /portal only.
                return <Route key={id} path={path ? `${portalPath(id)}/*` : portalPath(id)} element={<Page />} />;
              })}
              <Route path="*" element={<PortalMessage>{t('portal.notAvailableHere')}</PortalMessage>} />
            </Routes>
          </Suspense>
        </PortalSessionContext.Provider>
      )}
    </Shell>
  );
}

/** What signing in sends and keeps (his decision 4): a fixed short text, no banner. */
function PrivacyNote() {
  const { t } = useTranslation();
  return (
    <section aria-labelledby="portal-privacy" className="mt-4 flex gap-2.5 rounded-md border border-border p-3 text-xs text-muted-foreground">
      <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
      <div className="space-y-1">
        <h2 id="portal-privacy" className="font-medium text-foreground">{t('portal.privacy.title')}</h2>
        <p>{t('portal.privacy.text')}</p>
      </div>
    </section>
  );
}

function SignedOut() {
  const { t } = useTranslation();
  const errorText = usePortalErrorText();
  const [servers, setServers] = useState<PortalServerEntry[] | null>(null);
  const [server, setServer] = useState('');
  const [identity, setIdentity] = useState('');
  const [requestId, setRequestId] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    portalApi.servers()
      .then((list) => { setServers(list); if (list.length) setServer(`${list[0].configId}/${list[0].sid}`); })
      .catch((err) => { setServers([]); setError(errorText(err)); });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const selected = servers?.find((s) => `${s.configId}/${s.sid}` === server);
  const request = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    setBusy(true); setError(null);
    try {
      setRequestId((await portalApi.requestCode({ configId: selected.configId, sid: selected.sid, identity: identity.trim() })).requestId);
      setCode('');
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  const verify = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try { writeTokens(await portalApi.verify({ requestId: requestId!, code })); }
    catch (err) { setError(errorText(err, 'code')); } finally { setBusy(false); }
  };

  const footer = <PortalFooter privacyUrl={selected?.privacyUrl} imprintUrl={selected?.imprintUrl} />;
  if (!servers) return <Shell><PortalLoading /></Shell>;
  if (!servers.length) return <Shell><PortalMessage>{error ?? t('portal.notAvailable')}</PortalMessage></Shell>;

  return (
    <Shell footer={footer}>
      <Card>
        <CardHeader><CardTitle>{t('portal.signIn.title')}</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          {!requestId ? (
            // Own keys: otherwise React reuses the "Back" button as this form's submit button within the same click, which submits it.
            <form key="identity" onSubmit={request} className="space-y-4">
              <p className="text-sm text-muted-foreground">{t('portal.signIn.intro')}</p>
              {servers.length > 1 && (
                <div className="space-y-1.5">
                  <Label>{t('portal.signIn.server')}</Label>
                  <Select value={server} onValueChange={setServer}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {servers.map((s) => <SelectItem key={`${s.configId}/${s.sid}`} value={`${s.configId}/${s.sid}`}>{s.name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="portal-identity">{t('portal.signIn.identity')}</Label>
                <Input id="portal-identity" value={identity} onChange={(e) => setIdentity(e.target.value)} maxLength={128} autoComplete="username" required />
                <p className="text-xs text-muted-foreground">{t('portal.signIn.identityHint')}</p>
              </div>
              <Button type="submit" className="w-full" disabled={busy || !identity.trim() || !selected}>
                {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}{t('portal.signIn.sendCode')}
              </Button>
            </form>
          ) : (
            <form key="code" onSubmit={verify} className="space-y-4">
              <div className="flex gap-2 rounded-md border border-border bg-muted/40 p-3 text-sm text-muted-foreground">
                <MessageSquareText className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
                <span>{t('portal.signIn.sent')}</span>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="portal-code">{t('portal.signIn.code')}</Label>
                <Input id="portal-code" value={code} onChange={(e) => setCode(e.target.value)} maxLength={16}
                  autoComplete="one-time-code" autoCapitalize="characters" className="font-mono tracking-widest" required />
              </div>
              <Button type="submit" className="w-full" disabled={busy || !code.trim()}>
                {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}{t('portal.signIn.confirm')}
              </Button>
              <Button type="button" variant="ghost" className="w-full" onClick={() => { setRequestId(null); setError(null); }}>
                {t('portal.signIn.back')}
              </Button>
            </form>
          )}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </CardContent>
      </Card>
      <PrivacyNote />
    </Shell>
  );
}

export default function PortalApp() {
  const session = useSyncExternalStore(portalSession.subscribe, portalSession.get);
  const { t } = useTranslation();
  useEffect(() => { document.title = t('portal.title'); }, [t]);
  return (
    <BrowserRouter>
      <NoTrailingSlash />
      {session ? <SignedIn /> : <SignedOut />}
    </BrowserRouter>
  );
}

/** /portal/ and /portal/x/ become /portal and /portal/x, so the matching tab is marked as the current page. */
function NoTrailingSlash() {
  const { pathname, search, hash } = useLocation();
  if (pathname.length <= 1 || !pathname.endsWith('/')) return null;
  return <Navigate replace to={`${pathname.replace(/(?<!\/)\/+$/, '')}${search}${hash}`} />;
}
