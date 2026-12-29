import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, CheckCircle2, LifeBuoy, Loader2, Search } from 'lucide-react';
import type { TicketStatus } from '@ts6/common';
import { ticketsApi } from '@/api/tickets.api';
import { useTicket, useTicketAction, useTickets } from '@/hooks/use-tickets';
import { errorReason } from '@/lib/ts-errors';
import { useAuthStore } from '@/stores/auth.store';
import { useServerStore } from '@/stores/server.store';
import { DeleteButton, fileLink, NoticeFact } from '@/components/moderation/parts';
import { EmptyState } from '@/components/shared/EmptyState';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { TicketTextField, TicketThread } from '@/components/shared/TicketThread';
import { UserSentence } from '@/components/shared/UserAvatar';
import { formatTempDate } from '@/components/temporary-groups/TemporaryGroups';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

interface Filters { status: 'active' | 'closed' | 'all'; q: string }

function StatusBadge({ status }: { status: TicketStatus }) {
  const { t } = useTranslation();
  return <Badge variant={status === 'open' ? 'warning' : status === 'answered' ? 'success' : 'secondary'} className="whitespace-nowrap">{t(`pages.tickets.status.${status}`)}</Badge>;
}

/** The team's side of the portal's support tickets (#706). The one that is open stands in the address: ?ticket=. */
export default function Tickets() {
  const { t } = useTranslation();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const [params, setParams] = useSearchParams();
  // Kept here, so that the list looks the same after a look into a ticket.
  const [filters, setFilters] = useState<Filters>({ status: 'active', q: '' });
  const id = Number(params.get('ticket'));

  // A ticket belongs to one virtual server.
  const server = `${c}/${s}`;
  const shown = useRef(server);
  useEffect(() => {
    if (shown.current === server) return;
    shown.current = server;
    if (params.has('ticket')) setParams({}, { replace: true });
  }, [server, params, setParams]);

  if (!c || !s) return <EmptyState icon={LifeBuoy} title={t('pages.noServerSelected')} />;
  // The key starts each ticket fresh: a half-written answer belongs to the one it was written for.
  if (Number.isInteger(id) && id > 0) return <Ticket key={`${server}/${id}`} id={id} />;
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold">{t('nav.items.tickets')}</h1>
        <p className="mt-1 text-xs text-muted-foreground">{t('pages.tickets.subtitle')}</p>
      </div>
      <TicketOverview filters={filters} onFilters={setFilters} />
    </div>
  );
}

function TicketOverview({ filters, onFilters }: { filters: Filters; onFilters: (f: Filters) => void }) {
  const { t } = useTranslation();
  const [search, setSearch] = useState(filters.q);
  // The search box types freely; the list is asked once typing has paused.
  useEffect(() => {
    if (search === filters.q) return;
    const timer = setTimeout(() => onFilters({ ...filters, q: search }), 300);
    return () => clearTimeout(timer);
  }, [search, filters, onFilters]);
  const { data, error, isLoading } = useTickets({ status: filters.status === 'all' ? undefined : filters.status, q: filters.q || undefined });
  const filtered = filters.q !== '' || filters.status !== 'active';
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-auto">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" aria-hidden />
          <Input className="h-9 w-full pl-8 sm:w-80" placeholder={t('pages.tickets.search')} aria-label={t('pages.tickets.search')} value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <Select value={filters.status} onValueChange={(v) => onFilters({ ...filters, status: v as Filters['status'] })}>
          <SelectTrigger className="h-9 w-[190px]" aria-label={t('common.status')}><SelectValue /></SelectTrigger>
          <SelectContent>{(['active', 'closed', 'all'] as const).map((v) => <SelectItem key={v} value={v}>{t(`pages.tickets.filters.${v}`)}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      {isLoading ? <PageLoader /> : !data ? <LoadError error={error} /> : data.items.length === 0 ? (
        <EmptyState icon={LifeBuoy} title={t(filtered ? 'pages.tickets.noMatch' : 'pages.tickets.none')} description={filtered ? undefined : t('pages.tickets.emptyHint')} />
      ) : (
        <Card>
          <CardContent className="py-2 text-sm lounge:pt-2">
            <ul className="divide-y divide-border">
              {data.items.map((k) => (
                <li key={k.id}>
                  <Link to={`/tickets?ticket=${k.id}`} className="-mx-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-2 py-2.5 hover:bg-muted/50">
                    <span className="min-w-0 flex-1 basis-48">
                      <span className="block break-words font-medium"><span className="font-mono-data text-xs text-muted-foreground">#{k.id}</span> {k.subject}</span>
                      <span className="block break-words text-xs text-muted-foreground">{k.nickname} · {t('pages.moderation.lastChange', { date: formatTempDate(k.updatedAt) })}</span>
                    </span>
                    <StatusBadge status={k.status} />
                  </Link>
                </li>
              ))}
            </ul>
            {data.total > data.items.length && <p className="py-2 text-xs text-muted-foreground">{t('pages.tickets.cut', { shown: data.items.length, total: data.total })}</p>}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function Ticket({ id }: { id: number }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const isAdmin = useAuthStore((s) => s.isAdmin());
  const canSeeFile = useAuthStore((s) => s.can('moderation.view'));
  const { data: k, error, isLoading } = useTicket(id);
  const [draft, setDraft] = useState('');
  const answer = useTicketAction((c, s, text: string) => ticketsApi.answer(c, s, id, text), t('pages.tickets.toasts.answered'));
  const close = useTicketAction((c, s, _: void) => ticketsApi.close(c, s, id), t('pages.tickets.toasts.closed', { id }));
  const remove = useTicketAction((c, s, _: void) => ticketsApi.delete(c, s, id), t('pages.tickets.toasts.deleted'));
  const back = <Link to="/tickets" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="h-4 w-4" aria-hidden />{t('pages.tickets.all')}</Link>;

  if (isLoading) return <PageLoader />;
  // Deleted in the meantime: what is still in memory must not look as if it were there.
  if (!k || (error as any)?.response?.status === 404) return <div className="space-y-5">{back}<p role="alert" className="text-sm text-destructive">{errorReason(error, t)}</p></div>;
  return (
    <div className="space-y-5">
      {back}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="min-w-0 break-words text-xl font-semibold"><span className="font-mono-data text-base text-muted-foreground">#{k.id}</span> {k.subject}</h1>
          <StatusBadge status={k.status} />
        </div>
        <p className="break-words text-sm text-muted-foreground">
          {t('pages.tickets.from', { name: k.nickname, date: formatTempDate(k.createdAt) })}
          {canSeeFile && <> · <Link to={fileLink(k.uid)} className="underline underline-offset-2 hover:text-foreground">{t('pages.moderation.file')}</Link></>}
          {k.closedAt && <> · {t(k.closedBy === null ? 'pages.tickets.closedByUser' : 'pages.moderation.closedBy', { name: k.closedBy, date: formatTempDate(k.closedAt) })}</>}
        </p>
        <p className="break-all font-mono-data text-xs text-muted-foreground">{k.uid}</p>
      </div>
      <Card>
        <CardContent className="space-y-5 pt-5">
          <TicketThread messages={k.messages.map((m) => ({
            id: m.id, text: m.text, own: m.author !== null,
            head: m.author === null
              ? t('pages.moderation.by', { name: k.nickname, date: formatTempDate(m.createdAt) })
              : <UserSentence avatar={m.userAvatar} name={m.author} text={(name) => t('pages.moderation.by', { name, date: formatTempDate(m.createdAt) })} />,
            foot: m.author !== null && <NoticeFact notice={m.notice} />,
          }))} />
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (draft.trim()) answer.mutate(draft, { onSuccess: () => setDraft((d) => (d === draft ? '' : d)) }); }}>
            <TicketTextField label={t(k.status === 'closed' ? 'pages.tickets.answerReopens' : 'pages.tickets.answer')} value={draft} onChange={setDraft} />
            <p className="text-xs text-muted-foreground">{t('pages.tickets.answerHint')}</p>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" size="sm" disabled={!draft.trim() || answer.isPending}>{answer.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden />}{t('pages.tickets.send')}</Button>
              {k.status !== 'closed' && <Button type="button" size="sm" variant="outline" disabled={close.isPending || answer.isPending} onClick={() => close.mutate()}><CheckCircle2 className="mr-1.5 h-4 w-4" aria-hidden />{t('pages.tickets.close')}</Button>}
              {isAdmin && (
                <DeleteButton label={t('pages.tickets.delete')} title={t('pages.tickets.deleteTitle', { id })} description={t('pages.tickets.deleteDescription')}
                  busy={remove.isPending} onConfirm={(done) => remove.mutate(undefined, { onSuccess: () => navigate('/tickets', { replace: true }), onError: done })} />
              )}
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
