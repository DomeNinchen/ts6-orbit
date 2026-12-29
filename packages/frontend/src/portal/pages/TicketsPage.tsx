import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, Route, Routes, useNavigate, useParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import { ArrowLeft } from 'lucide-react';
import { TICKET_LIMITS, type PortalTicketSummary, type PortalTicketView } from '@ts6/common';
import { TicketTextField, TicketThread } from '@/components/shared/TicketThread';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { errorReason } from '@/lib/ts-errors';
import { portalPath } from '../features';
import { portalHttp } from '../portal-api';
import { PortalLoading, PortalMessage, PortalPage, usePortalErrorText } from '../ui';

const REFRESH_MS = 30_000;

/** The real reason where the backend names one; without a code it is about the portal itself. */
function useReason() {
  const { t } = useTranslation();
  const errorText = usePortalErrorText();
  return (err: any): string => (err?.response?.data?.code ? errorReason(err, t) : errorText(err, 'feature'));
}

/** Reads now and every 30 seconds. `error` only while there is nothing to show, or what was shown is gone. */
function useLive<T>(url: string) {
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

function StatusBadge({ status }: { status: PortalTicketSummary['status'] }) {
  const { t } = useTranslation();
  return <Badge variant={status === 'answered' ? 'success' : status === 'open' ? 'warning' : 'secondary'} className="whitespace-nowrap">{t(`portal.tickets.status.${status}`)}</Badge>;
}

const useDate = () => {
  const { i18n } = useTranslation();
  return (iso: string) => new Date(iso).toLocaleString(i18n.language, { dateStyle: 'medium', timeStyle: 'short' });
};

/** "Tickets" (#706): write to the server's team, see the answers, write again. */
export default function TicketsPage() {
  return <Routes><Route index element={<TicketList />} /><Route path=":id" element={<KeyedTicket />} /></Routes>;
}

function TicketList() {
  const { t } = useTranslation();
  const date = useDate();
  const reason = useReason();
  const navigate = useNavigate();
  const { data, error, load } = useLive<PortalTicketSummary[]>('/tickets');
  const [subject, setSubject] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  if (error) return <PortalMessage>{error}</PortalMessage>;
  if (!data) return <PortalLoading />;
  const full = data.filter((k) => k.status !== 'closed').length >= TICKET_LIMITS.notClosedMax;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem('');
    try {
      const { id } = (await portalHttp.post('/tickets', { subject, text })).data as PortalTicketSummary;
      void navigate(`${portalPath('tickets')}/${id}`);
    } catch (err) {
      setProblem(reason(err));
      setBusy(false);
      void load();
    }
  };

  return (
    <PortalPage title={t('portal.features.tickets.name')}>
      <div className="space-y-5 text-sm">
        <p className="text-muted-foreground">{t('portal.tickets.intro')}</p>
        {data.length > 0 && (
          <ul className="divide-y divide-border border-y border-border">
            {data.map((k) => (
              <li key={k.id}>
                <Link to={`${portalPath('tickets')}/${k.id}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 hover:bg-muted/50">
                  <span className="min-w-0 flex-1 basis-40">
                    <span className="block break-words font-medium"><span className="font-mono-data text-xs text-muted-foreground">#{k.id}</span> {k.subject}</span>
                    <span className="block text-xs text-muted-foreground">{t('portal.tickets.lastChange', { date: date(k.updatedAt) })}</span>
                  </span>
                  <StatusBadge status={k.status} />
                </Link>
              </li>
            ))}
          </ul>
        )}
        <p role="status" className={problem ? 'text-destructive' : 'sr-only'}>{problem}</p>
        {full ? <p className="text-muted-foreground">{t('portal.tickets.errors.limit', { detail: TICKET_LIMITS.notClosedMax })}</p> : (
          <form onSubmit={(e) => { void submit(e); }} className="space-y-4" aria-labelledby="portal-ticket-new">
            <h2 id="portal-ticket-new" className="font-semibold">{t('portal.tickets.new')}</h2>
            <div className="space-y-1.5">
              <Label htmlFor="portal-ticket-subject">{t('portal.tickets.subject')}</Label>
              <Input id="portal-ticket-subject" value={subject} maxLength={TICKET_LIMITS.subjectMax} disabled={busy} autoComplete="off" onChange={(e) => setSubject(e.target.value.replace(/\p{Cc}/gu, ' '))} />
            </div>
            <TicketTextField label={t('portal.tickets.text')} value={text} onChange={setText} disabled={busy} />
            <Button type="submit" disabled={busy || !subject.trim() || !text.trim()}>{t('portal.tickets.send')}</Button>
          </form>
        )}
      </div>
    </PortalPage>
  );
}

function KeyedTicket() {
  const { id = '' } = useParams();
  return <Ticket key={id} id={id} />;
}

function Ticket({ id }: { id: string }) {
  const { t } = useTranslation();
  const date = useDate();
  const reason = useReason();
  const url = `/tickets/${encodeURIComponent(id)}`;
  const { data: k, error, load } = useLive<PortalTicketView>(url);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const back = <Link to={portalPath('tickets')} className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="h-4 w-4" aria-hidden />{t('portal.tickets.all')}</Link>;
  if (error) return <>{back}<PortalMessage>{error}</PortalMessage></>;
  if (!k) return <PortalLoading />;
  const closed = k.status === 'closed';

  const run = async (action: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setNote(null);
    try {
      await action();
      if (done) setNote({ text: done, error: false });
    } catch (err) {
      setNote({ text: reason(err), error: true });
    }
    await load();
    setBusy(false);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim()) void run(async () => { await portalHttp.post(`${url}/messages`, { text }); setText(''); }, t('portal.tickets.sent'));
  };

  return (
    <>
      {back}
      <PortalPage title={<><span className="font-mono-data text-base font-normal text-muted-foreground">#{k.id}</span> {k.subject}</>}>
        <div className="space-y-5 text-sm">
          <StatusBadge status={k.status} />
          <TicketThread messages={k.messages.map((m) => ({ id: m.id, text: m.text, own: !m.fromTeam, head: t(m.fromTeam ? 'portal.tickets.byTeam' : 'portal.tickets.byYou', { date: date(m.createdAt) }) }))} />
          <p role="status" className={note?.error ? 'text-destructive' : 'text-muted-foreground'}>{note?.text ?? (closed ? t('portal.tickets.closedHint') : '')}</p>
          <form onSubmit={submit} className="space-y-3">
            <TicketTextField label={t(closed ? 'portal.tickets.reopen' : 'portal.tickets.write')} value={text} onChange={setText} disabled={busy} />
            <div className="flex flex-wrap justify-between gap-2">
              <Button type="submit" disabled={busy || !text.trim()}>{t('portal.tickets.send')}</Button>
              {!closed && <Button type="button" variant="outline" disabled={busy} onClick={() => { void run(() => portalHttp.post(`${url}/close`)); }}>{t('portal.tickets.close')}</Button>}
            </div>
          </form>
        </div>
      </PortalPage>
    </>
  );
}
