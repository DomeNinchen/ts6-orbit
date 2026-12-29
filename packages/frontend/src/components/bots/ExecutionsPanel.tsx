import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import i18n from '@/lib/i18n';
import { AlertTriangle, Ban, CheckCircle2, CircleSlash, ClipboardCheck, Hourglass, Loader2, RotateCcw, X, XCircle } from 'lucide-react';
import { toast } from 'sonner';
import { botsApi } from '@/api/bots.api';
import { useBots } from '@/hooks/use-bots';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { FlowMetricsTable } from '@/components/bots/FlowMetricsTable';
import { LoadError, LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { uncheckedClid } from '@/lib/execution-rerun';
import { formatDuration } from '@/lib/flow-duration';
import { errorReason } from '@/lib/ts-errors';
import { cn } from '@/lib/utils';

interface Execution {
  id: number;
  triggeredBy: string;
  triggerData: string | null;
  status: 'running' | 'waiting' | 'awaiting_approval' | 'completed' | 'failed' | 'dropped' | 'interrupted' | 'cancelled' | string;
  startedAt: string;
  endedAt: string | null;
  error: string | null;
  /** When the Delay a 'waiting' execution sits in ends. */
  resumeAt: string | null;
  /** The execution this one repeats, started by hand. */
  rerunOf: number | null;
}

interface ExecutionLog {
  id: number;
  /** Another flow's id: the line comes from a subflow this execution called. */
  flowId: number;
  nodeName: string | null;
  level: string;
  message: string;
  timestamp: string;
}

const POLL_MS = 5000;

const OPEN = ['running', 'waiting', 'awaiting_approval'];
const RERUNNABLE = ['failed', 'cancelled', 'interrupted'];

const STATUS_ICON: Record<string, { icon: typeof CheckCircle2; className: string }> = {
  running: { icon: Loader2, className: 'text-primary animate-spin' },
  waiting: { icon: Hourglass, className: 'text-sky-700 dark:text-sky-300' },
  awaiting_approval: { icon: ClipboardCheck, className: 'text-amber-700 dark:text-amber-400' },
  completed: { icon: CheckCircle2, className: 'text-emerald-700 dark:text-emerald-400' },
  failed: { icon: XCircle, className: 'text-destructive' },
  dropped: { icon: AlertTriangle, className: 'text-amber-700 dark:text-amber-400' },
  interrupted: { icon: CircleSlash, className: 'text-orange-700 dark:text-orange-300' },
  cancelled: { icon: Ban, className: 'text-muted-foreground' },
};

const LEVEL_VARIANT: Record<string, 'secondary' | 'warning' | 'destructive'> = {
  info: 'secondary',
  warn: 'warning',
  error: 'destructive',
};

function duration(from: string, to: string | null): string | null {
  return to && formatDuration(new Date(to).getTime() - new Date(from).getTime());
}

/** Number of triggers a 'dropped' row stands for (one row per flow, trigger type and minute). */
function droppedCount(execution: Execution): number {
  try { return Number(JSON.parse(execution.triggerData || '{}').dropped) || 1; } catch { return 1; }
}

/**
 * The flow's last 50 executions and the log of the one picked, as a side panel
 * of the flow editor. Polls while open so running executions move on by themselves.
 */
export function ExecutionsPanel({ botId, onClose }: { botId: number; onClose: () => void }) {
  const { t } = useTranslation();
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const { data: bots } = useBots();
  const subflowName = (id: number) => bots?.find((b: { id: number; name: string }) => b.id === id)?.name ?? `#${id}`;

  const { data: executions, isLoading, error } = useQuery<Execution[]>({
    queryKey: ['bot-executions', botId],
    queryFn: () => botsApi.executions(botId),
    refetchInterval: POLL_MS,
  });
  const selected = executions?.find((e) => e.id === selectedId) ?? null;

  const queryClient = useQueryClient();
  const [rerunning, setRerunning] = useState<Execution | null>(null);
  const reload = () => {
    queryClient.invalidateQueries({ queryKey: ['bot-executions', botId] });
    queryClient.invalidateQueries({ queryKey: ['bot-execution-logs', botId] });
    queryClient.invalidateQueries({ queryKey: ['bot-metrics', botId] });
  };
  const failed = (title: string) => (err: any) => {
    const { code, details } = err?.response?.data ?? {};
    toast.error(t(title), { description: t(`pages.botEditor.executions.errors.${code}`, { name: details, defaultValue: errorReason(err, t) }) });
  };
  const cancel = useMutation({
    mutationFn: (id: number) => botsApi.cancelExecution(botId, id),
    onSuccess: (_res, id) => toast.success(t('pages.botEditor.executions.cancelled', { id })),
    onError: failed('pages.botEditor.executions.cancelFailed'),
    onSettled: reload,
  });
  const rerun = useMutation({
    mutationFn: (id: number) => botsApi.rerunExecution(botId, id),
    onSuccess: () => toast.success(t('pages.botEditor.executions.rerunStarted')),
    onError: failed('pages.botEditor.executions.rerunFailed'),
    onSettled: () => { setRerunning(null); reload(); },
  });
  const unchecked = rerunning && uncheckedClid(rerunning.triggerData);

  const { data: logs, isLoading: logsLoading, error: logsError } = useQuery<ExecutionLog[]>({
    queryKey: ['bot-execution-logs', botId, selectedId],
    queryFn: () => botsApi.executionLogs(botId, selectedId!),
    enabled: !!selected && selected.status !== 'dropped',
    refetchInterval: selected && OPEN.includes(selected.status) ? POLL_MS : false,
  });

  return (
    <div className="flex w-80 shrink-0 flex-col border-l border-border bg-card/50 @max-2xl:absolute @max-2xl:inset-0 @max-2xl:z-40 @max-2xl:w-full @max-2xl:border-l-0 @max-2xl:bg-card">
      <div className="flex items-center justify-between p-3 pb-2">
        <p className="font-display text-xs font-semibold tracking-wide">{t('pages.botEditor.executions.button')}</p>
        <Button variant="ghost" size="icon" className="h-6 w-6" onClick={onClose} title={t('common.close')}>
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
      <FlowMetricsTable botId={botId} />

      <p className="px-3 pb-1.5 pt-3 font-display text-xs font-semibold tracking-wide">{t('pages.botEditor.executions.title')}</p>
      <ScrollArea className="min-h-0 flex-1 border-b border-border">
        <div className="space-y-1 p-2 pt-0">
          {isLoading && <LoadingSpinner />}
          {error && !executions && <LoadError error={error} />}
          {executions?.length === 0 && (
            <p className="p-2 text-xs text-muted-foreground">{t('pages.botEditor.executions.empty')}</p>
          )}
          {executions?.map((e) => {
            const { icon: Icon, className } = STATUS_ICON[e.status] ?? STATUS_ICON.completed;
            const took = duration(e.startedAt, e.endedAt);
            return (
              <button
                key={e.id}
                type="button"
                onClick={() => setSelectedId(e.id)}
                className={cn(
                  'flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted/60',
                  e.id === selectedId && 'bg-muted ring-1 ring-inset ring-primary-text',
                )}
              >
                <Icon className={cn('mt-0.5 h-3.5 w-3.5 shrink-0', className)} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center justify-between gap-2">
                    <span className="font-medium">
                      {e.status === 'dropped'
                        ? t('pages.botEditor.executions.droppedRow', { count: droppedCount(e), trigger: e.triggeredBy })
                        : `#${e.id} · ${e.triggeredBy}`}
                    </span>
                    <span className="shrink-0 text-[10px] text-muted-foreground">{new Date(e.startedAt).toLocaleString(i18n.language)}</span>
                  </span>
                  <span className="block text-[10px] text-muted-foreground">
                    {t(`pages.botEditor.executions.status.${e.status}`, { defaultValue: e.status })}
                    {(e.status === 'waiting' || e.status === 'awaiting_approval') && e.resumeAt && ` · ${t('pages.botEditor.executions.waitingUntil', { time: new Date(e.resumeAt).toLocaleTimeString(i18n.language) })}`}
                    {/* Only for these: an interrupted or cancelled row's endedAt can be the next start after a crash, not when it stopped. */}
                    {took && (e.status === 'completed' || e.status === 'failed') && ` · ${took}`}
                  </span>
                  {/* A completed row carries a note only when a Debounce merged it into a later run. */}
                  {e.error && (e.status === 'failed' || e.status === 'interrupted' || e.status === 'cancelled' || e.status === 'completed') && (
                    <span
                      className={cn('block truncate text-[10px]', e.status === 'failed' ? 'text-destructive' : e.status === 'interrupted' ? 'text-orange-800 dark:text-orange-300' : 'text-muted-foreground')}
                      title={e.error}
                    >
                      {e.error}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      </ScrollArea>

      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-1.5 p-3">
          {!selected && <p className="text-xs text-muted-foreground">{t('pages.botEditor.executions.pickOne')}</p>}
          {selected?.status === 'dropped' && (
            <p className="text-xs text-muted-foreground">
              {t('pages.botEditor.executions.droppedDetail', { count: droppedCount(selected) })}
            </p>
          )}
          {selected && selected.status !== 'dropped' && (
            <>
              <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
                <p className="font-display text-xs font-semibold tracking-wide">
                  {t('pages.botEditor.executions.logTitle', { id: selected.id })}
                </p>
                {OPEN.includes(selected.status) && (
                  <Button variant="outline" size="sm" className="h-7 text-xs" disabled={cancel.isPending} onClick={() => cancel.mutate(selected.id)}>
                    <Ban className="mr-1 h-3.5 w-3.5" /> {t('pages.botEditor.executions.cancel')}
                  </Button>
                )}
                {RERUNNABLE.includes(selected.status) && (
                  <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setRerunning(selected)}>
                    <RotateCcw className="mr-1 h-3.5 w-3.5" /> {t('pages.botEditor.executions.rerun')}
                  </Button>
                )}
              </div>
              {selected.rerunOf && <p className="text-[11px] text-muted-foreground">{t('pages.botEditor.executions.rerunOf', { id: selected.rerunOf })}</p>}
              {logsLoading && <LoadingSpinner />}
              {logsError && !logs && <LoadError error={logsError} />}
              {logs?.length === 0 && <p className="text-xs text-muted-foreground">{t('pages.botEditor.executions.noLogs')}</p>}
              {logs?.map((l) => (
                <div key={l.id} className="space-y-0.5 text-[11px]">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono-data text-[10px] text-muted-foreground">
                      {new Date(l.timestamp).toLocaleTimeString(i18n.language)}
                    </span>
                    <Badge variant={LEVEL_VARIANT[l.level] ?? 'secondary'} className="px-1 py-0 text-[9px]">{l.level}</Badge>
                    {l.flowId !== botId && (
                      <Badge variant="outline" className="max-w-[45%] truncate px-1 py-0 text-[9px]">{t('pages.botEditor.test.inSubflow', { name: subflowName(l.flowId) })}</Badge>
                    )}
                    {l.nodeName && <span className="truncate text-muted-foreground">{l.nodeName}</span>}
                  </div>
                  <p className="break-words">{l.message}</p>
                </div>
              ))}
            </>
          )}
        </div>
      </ScrollArea>

      <ConfirmDialog
        open={!!rerunning}
        onOpenChange={(open) => { if (!open) setRerunning(null); }}
        title={t('pages.botEditor.executions.rerunTitle', { id: rerunning?.id })}
        description={t('pages.botEditor.executions.rerunDescription')}
        confirmLabel={t('pages.botEditor.executions.rerun')}
        loading={rerun.isPending}
        onConfirm={() => rerun.mutate(rerunning!.id)}
      >
        {unchecked && (
          <p className="flex gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-500">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            {t('pages.botEditor.executions.rerunUnchecked', { clid: unchecked })}
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}
