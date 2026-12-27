import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import i18n from '@/lib/i18n';
import { Check, Pencil, RotateCcw, X } from 'lucide-react';
import { flowDiff, FLOW_VERSION_NOTE_MAX, type FlowVersionSummary } from '@ts6/common';
import { botsApi } from '@/api/bots.api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { LoadError, LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { UserName } from '@/components/shared/UserAvatar';
import { secretErrorMessage } from '@/components/bots/BotSecretsCard';
import { DiffView } from '@/components/bots/FlowTemplateDialogs';
import { cn } from '@/lib/utils';
import { errorReason } from '@/lib/ts-errors';

/**
 * The flow's saved versions (#48) as a side panel of the editor: pick one to see what changed from it
 * to the newest, two to compare them; one older version can be put back (as a new version).
 */
export function VersionsPanel({ botId, onClose }: { botId: number; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [picked, setPicked] = useState<number[]>([]);
  const [editing, setEditing] = useState<{ id: number; note: string } | null>(null);
  const [restoreOpen, setRestoreOpen] = useState<false | 'ask' | 'deletes'>(false);

  const { data: versions, isLoading, error } = useQuery<FlowVersionSummary[]>({ queryKey: ['bot-versions', botId], queryFn: () => botsApi.versions(botId) });
  const newest = versions?.[0];
  // Older -> newer: the two picked, or the one picked and the newest.
  const pair = (() => {
    if (!versions || !picked.length) return null;
    const ids = picked.length === 2 ? picked : [picked[0], newest!.id];
    return [Math.min(...ids), Math.max(...ids)] as const;
  })();
  const from = useQuery({ queryKey: ['bot-version', botId, pair?.[0]], queryFn: () => botsApi.version(botId, pair![0]), enabled: !!pair });
  const to = useQuery({ queryKey: ['bot-version', botId, pair?.[1]], queryFn: () => botsApi.version(botId, pair![1]), enabled: !!pair });
  const diff = from.data && to.data ? flowDiff(from.data.flowData as any, to.data.flowData as any) : null;
  const restoreTarget = picked.length === 1 && picked[0] !== newest?.id ? versions?.find((v) => v.id === picked[0]) : undefined;

  const when = (v: FlowVersionSummary | undefined) => (v ? new Date(v.createdAt).toLocaleString(i18n.language) : '');

  const saveNote = useMutation({
    mutationFn: ({ id, note }: { id: number; note: string }) => botsApi.setVersionNote(botId, id, note),
    onSuccess: () => { setEditing(null); qc.invalidateQueries({ queryKey: ['bot-versions', botId] }); },
    onError: (err) => toast.error(t('pages.botEditor.versions.noteFailed'), { description: errorReason(err, t) }),
  });

  const restore = useMutation({
    mutationFn: (confirmDeletes: boolean) => botsApi.restoreVersion(botId, restoreTarget!.id, confirmDeletes),
    onSuccess: (res: any) => {
      setRestoreOpen(false);
      setPicked([]);
      qc.invalidateQueries({ queryKey: ['bot-versions', botId] });
      qc.invalidateQueries({ queryKey: ['bot', botId] });
      qc.invalidateQueries({ queryKey: ['bots'] });
      if (res?.approvalRevoked) toast.warning(t('pages.botEditor.approvalRevoked'));
      else toast.success(t('pages.botEditor.versions.restored'));
      if (res?.callersApprovalRevoked?.length) toast.warning(t('pages.botEditor.subflow.callersApprovalRevoked', { names: res.callersApprovalRevoked.join(', ') }));
    },
    onError: (err: any) => {
      const code = err?.response?.data?.code;
      if (code === 'CONFIRM_DELETES') return setRestoreOpen('deletes');
      setRestoreOpen(false);
      if (code === 'SUBFLOW_CYCLE') return void toast.error(t('pages.botEditor.subflow.cycle'));
      if (code === 'SUBFLOW_NOT_FOUND') return void toast.error(t('pages.botEditor.subflow.notFound'));
      toast.error(t('pages.botEditor.versions.restoreFailed'), { description: secretErrorMessage(t, err) ?? errorReason(err, t) });
    },
  });

  const toggle = (id: number) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id].slice(-2)));

  return (
    <div className="flex w-80 shrink-0 flex-col border-l border-border bg-card/50 @max-2xl:absolute @max-2xl:inset-0 @max-2xl:z-40 @max-2xl:w-full @max-2xl:border-l-0 @max-2xl:bg-card">
      <div className="flex items-center justify-between p-3 pb-2">
        <p className="font-display text-xs font-semibold tracking-wide">{t('pages.botEditor.versions.title')}</p>
        <Button variant="ghost" size="icon" className="h-6 w-6" onClick={onClose} title={t('common.close')}>
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
      <p className="px-3 pb-2 text-[10px] text-muted-foreground">{t('pages.botEditor.versions.hint')}</p>

      <ScrollArea className="min-h-0 flex-1 border-b border-border">
        <div className="space-y-1 p-2 pt-0">
          {isLoading && <LoadingSpinner />}
          {error && !versions && <LoadError error={error} />}
          {versions?.map((v, i) => (
            <div
              key={v.id}
              className={cn('rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-muted/60', picked.includes(v.id) && 'bg-muted ring-1 ring-inset ring-primary-text')}
            >
              <button type="button" onClick={() => toggle(v.id)} aria-pressed={picked.includes(v.id)} className="w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <span className="flex items-center justify-between gap-2">
                  <span className="font-medium">{when(v)}</span>
                  {i === 0 && <Badge variant="secondary" className="px-1 py-0 text-[9px]">{t('pages.botEditor.versions.current')}</Badge>}
                </span>
                <span className="block text-[10px] text-muted-foreground">
                  {t(`pages.botEditor.versions.source.${v.source}`, { defaultValue: v.source })}
                  {v.source === 'restore' && v.restoredFrom && ` #${v.restoredFrom}`}
                  {v.createdBy && <> · <UserName avatar={v.userAvatar} name={v.createdBy} /></>}
                  {` · #${v.id}`}
                </span>
              </button>
              {editing?.id === v.id ? (
                <form className="mt-1 flex gap-1" onSubmit={(e) => { e.preventDefault(); saveNote.mutate(editing); }}>
                  <Input
                    autoFocus
                    value={editing.note}
                    maxLength={FLOW_VERSION_NOTE_MAX}
                    onChange={(e) => setEditing({ id: v.id, note: e.target.value })}
                    className="h-6 text-[11px]"
                    aria-label={t('pages.botEditor.versions.note')}
                  />
                  <Button type="submit" variant="ghost" size="icon" className="h-6 w-6 shrink-0" disabled={saveNote.isPending} title={t('common.save')}><Check className="h-3.5 w-3.5" /></Button>
                  <Button type="button" variant="ghost" size="icon" className="h-6 w-6 shrink-0" onClick={() => setEditing(null)} title={t('common.cancel')}><X className="h-3.5 w-3.5" /></Button>
                </form>
              ) : (
                <button
                  type="button"
                  onClick={() => setEditing({ id: v.id, note: v.note ?? '' })}
                  className="mt-0.5 flex w-full items-start gap-1 text-left text-[10px] text-muted-foreground hover:text-foreground"
                >
                  <Pencil className="mt-0.5 h-2.5 w-2.5 shrink-0" />
                  <span className={cn('break-words', v.note ? 'text-foreground' : 'italic')}>{v.note || t('pages.botEditor.versions.addNote')}</span>
                </button>
              )}
            </div>
          ))}
        </div>
      </ScrollArea>

      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-2 p-3">
          {!pair && <p className="text-xs text-muted-foreground">{t('pages.botEditor.versions.pickOne')}</p>}
          {pair && (
            <>
              {(from.isLoading || to.isLoading) && <LoadingSpinner />}
              {!diff && (from.error || to.error) && <LoadError error={from.error ?? to.error} />}
              {diff && (
                <div className="text-xs">
                  <DiffView
                    open
                    diff={diff}
                    title={t('pages.botEditor.versions.compareTitle', { from: `#${pair[0]}`, to: pair[1] === newest?.id ? t('pages.botEditor.versions.current') : `#${pair[1]}` })}
                  />
                </div>
              )}
              {restoreTarget && (
                <Button size="sm" variant="outline" className="h-7 w-full" onClick={() => setRestoreOpen('ask')}>
                  <RotateCcw className="mr-1 h-3.5 w-3.5" /> {t('pages.botEditor.versions.restore', { id: restoreTarget.id })}
                </Button>
              )}
            </>
          )}
        </div>
      </ScrollArea>

      <ConfirmDialog
        open={restoreOpen !== false}
        onOpenChange={(o) => !o && setRestoreOpen(false)}
        title={restoreOpen === 'deletes' ? t('pages.botList.confirmDeletesTitle') : t('pages.botEditor.versions.restoreTitle', { when: when(restoreTarget) })}
        description={restoreOpen === 'deletes' ? t('pages.botList.confirmDeletesDescription') : t('pages.botEditor.versions.restoreDescription')}
        confirmLabel={t('pages.botEditor.versions.restoreConfirm')}
        loading={restore.isPending}
        onConfirm={() => restore.mutate(restoreOpen === 'deletes')}
        destructive={restoreOpen === 'deletes'}
      />
    </div>
  );
}
