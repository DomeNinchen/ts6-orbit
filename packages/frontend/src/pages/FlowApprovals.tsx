import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ShieldCheck, Check, X, Server } from 'lucide-react';
import { toast } from 'sonner';
import type { FlowApprovalItem } from '@ts6/common';
import { useFlowApprovals } from '@/hooks/use-bots';
import { useAllServers, useServerLabel } from '@/hooks/use-servers';
import { isOnServer } from '@/lib/server-scope';
import { useServerStore } from '@/stores/server.store';
import { botsApi } from '@/api/bots.api';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { EmptyState } from '@/components/shared/EmptyState';
import { UserSentence } from '@/components/shared/UserAvatar';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { errorReason } from '@/lib/ts-errors';

const STATUS_VARIANT: Record<string, 'success' | 'destructive' | 'warning' | 'secondary'> = {
  approved: 'success',
  rejected: 'destructive',
  expired: 'warning',
  cancelled: 'secondary',
};

/** One approval: what the flow wants to do, with the values of this run, and the decision buttons. */
function ApprovalCard({ item, server, onDecide, busy }: { item: FlowApprovalItem; server: string; onDecide?: (decision: 'approve' | 'reject') => void; busy: boolean }) {
  const { t, i18n } = useTranslation();
  const time = (iso: string) => new Date(iso).toLocaleString(i18n.language);
  const events = Object.entries(item.context.eventData).filter(([, v]) => v !== '' && v !== undefined);
  return (
    <Card className={cn(item.status === 'pending' && 'border-amber-500/40')}>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm font-semibold break-all">#{item.id} · {item.flowName}</CardTitle>
          {item.status === 'pending'
            ? <Badge variant="warning">{t('pages.flowApprovals.until', { time: time(item.expiresAt) })}</Badge>
            : <Badge variant={STATUS_VARIANT[item.status] ?? 'secondary'}>{t(`pages.flowApprovals.status.${item.status}`)}</Badge>}
        </div>
        <Badge variant="outline" className="w-fit max-w-full text-[10px]" title={server}><span className="truncate">{server}</span></Badge>
        <p className="text-xs text-muted-foreground">
          {t('pages.flowApprovals.asked', { time: time(item.createdAt), trigger: item.triggeredBy })}
          {item.decidedAt && item.status !== 'pending' && (
            <> · <UserSentence avatar={item.userAvatar} name={item.decidedBy ?? ''} text={(by) => t('pages.flowApprovals.decided', { time: time(item.decidedAt!), by })} /></>
          )}
        </p>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        {item.context.text && <p className="whitespace-pre-wrap break-words">{item.context.text}</p>}
        {item.context.actions.length > 0 && (
          <div className="space-y-1">
            <p className="font-medium text-muted-foreground">{t('pages.flowApprovals.actions')}</p>
            {item.context.actions.map((a, i) => (
              <div key={i} className="rounded-md border border-border/60 bg-muted/30 p-2">
                <p className="font-medium">{a.label || a.actionType} <span className="font-mono-data text-muted-foreground">({a.actionType})</span></p>
                <dl className="mt-1 grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-0.5">
                  {Object.entries(a.fields).map(([k, v]) => (
                    <div key={k} className="contents"><dt className="font-mono-data text-muted-foreground">{k}</dt><dd className="break-all">{v}</dd></div>
                  ))}
                </dl>
              </div>
            ))}
          </div>
        )}
        {events.length > 0 && (
          <details>
            <summary className="cursor-pointer text-muted-foreground">{t('pages.flowApprovals.eventData', { count: events.length })}</summary>
            <dl className="mt-1 grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-0.5">
              {events.map(([k, v]) => (
                <div key={k} className="contents"><dt className="font-mono-data text-muted-foreground">{k}</dt><dd className="break-all">{String(v)}</dd></div>
              ))}
            </dl>
          </details>
        )}
        {item.status === 'pending' && (item.mayDecide && onDecide ? (
          <div className="flex flex-wrap gap-2 pt-1">
            <Button size="sm" disabled={busy} onClick={() => onDecide('approve')}><Check className="h-4 w-4 mr-1" />{t('pages.flowApprovals.approve')}</Button>
            <Button size="sm" variant="destructive" disabled={busy} onClick={() => onDecide('reject')}><X className="h-4 w-4 mr-1" />{t('pages.flowApprovals.reject')}</Button>
          </div>
        ) : <p className="text-muted-foreground">{t('pages.flowApprovals.otherRoles')}</p>)}
      </CardContent>
    </Card>
  );
}

/** The approvals bot flows ask for before a critical action (#49): decide the pending ones, see the last decided - of the server chosen in the header, or of all. */
export default function FlowApprovals() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { selectedConfigId, selectedSid, setAllServers } = useServerStore();
  const all = useAllServers();
  const serverLabel = useServerLabel();
  const { data, isLoading, error } = useFlowApprovals({
    on: all || !selectedConfigId ? undefined : { configId: selectedConfigId, sid: Number(selectedSid) || undefined },
  });
  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: number; decision: 'approve' | 'reject' }) => botsApi.decideApproval(id, decision),
    onSuccess: (_res, { decision }) => toast.success(t(decision === 'approve' ? 'pages.flowApprovals.approvedToast' : 'pages.flowApprovals.rejectedToast')),
    onError: (err: any) => {
      const code = err?.response?.data?.code;
      const known = code === 'APPROVAL_GONE' ? 'gone' : code === 'APPROVAL_FLOW_OFF' ? 'flowOff' : code === 'APPROVAL_ROLE' ? 'otherRoles' : code === 'APPROVAL_RESTARTING' ? 'restarting' : null;
      toast.error(t('pages.flowApprovals.decideFailed'), { description: known ? t(`pages.flowApprovals.${known}`) : errorReason(err, t) });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['flow-approvals'] }),
  });

  if (isLoading) return <PageLoader />;
  if (error && !data) return <LoadError error={error} />;
  const allPending = data?.pending ?? [];
  const pending = all ? allPending : allPending.filter((item) => isOnServer(item, selectedConfigId, selectedSid));
  const elsewhere = allPending.length - pending.length;
  const recent = data?.recent ?? [];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-xl font-semibold">{t('pages.flowApprovals.title')}</h1>
        {pending.length > 0 && <Badge variant="warning">{pending.length}</Badge>}
      </div>
      <p className="text-sm text-muted-foreground">{t('pages.flowApprovals.intro')}</p>

      {elsewhere > 0 && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
          <span>{t('pages.flowApprovals.elsewhere', { count: elsewhere })}</span>
          <Button size="sm" variant="outline" onClick={() => setAllServers(true)}><Server className="h-4 w-4 mr-1" />{t('pages.flowApprovals.showAllServers')}</Button>
        </div>
      )}

      {pending.length === 0
        ? <EmptyState icon={ShieldCheck} title={t('pages.flowApprovals.noneTitle')} description={t(all ? 'pages.flowApprovals.noneDescription' : 'pages.flowApprovals.noneHereDescription')} />
        : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {pending.map((item) => (
              <ApprovalCard key={item.id} item={item} server={serverLabel(item)} busy={decide.isPending} onDecide={(decision) => decide.mutate({ id: item.id, decision })} />
            ))}
          </div>
        )}

      {recent.length > 0 && (
        <div className="space-y-3">
          <h2 className="text-sm font-semibold text-muted-foreground">{t('pages.flowApprovals.recent')}</h2>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {recent.map((item) => <ApprovalCard key={item.id} item={item} server={serverLabel(item)} busy={false} />)}
          </div>
        </div>
      )}
    </div>
  );
}
