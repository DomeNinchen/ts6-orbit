import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Undo2 } from 'lucide-react';
import { toast } from 'sonner';
import type { BulkUndoAction, UiChangeLogEntry } from '@ts6/common';
import i18n from '@/lib/i18n';
import { errorReason } from '@/lib/ts-errors';
import { bulkUndoApi, type BulkUndoRef } from '@/api/bulk-undo.api';
import { useBulkResultStore } from '@/stores/bulk-result.store';
import { BulkPreview, reportBulk } from '@/components/shared/BulkResultDialog';
import { LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

export const BULK_ACTION_LABEL: Record<BulkUndoAction, string> = {
  move: 'pages.clients.move', ban: 'pages.clients.ban', describe: 'pages.clients.describe', 'clientdb-ban': 'components.bulkUndo.clientDbBan',
};

/** At a bulk action that is listed somewhere (R9 stage 4): the button that takes it back and until when, or who did. */
export function BulkUndoStatus({ target, undo }: { target: BulkUndoRef; undo: NonNullable<UiChangeLogEntry['undo']> }) {
  const { t } = useTranslation();
  const startUndo = useBulkResultStore((s) => s.startUndo);
  const at = (iso: string) => new Date(iso).toLocaleString(i18n.language);
  if ('undoneAt' in undo) return <p className="text-xs text-muted-foreground">{t('components.bulkUndo.undoneBy', { user: undo.undoneBy, date: at(undo.undoneAt) })}</p>;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <Button size="sm" variant="outline" onClick={() => startUndo(target)}>
        <Undo2 className="h-3.5 w-3.5 mr-1.5" /> {t('components.bulkUndo.undo')}
      </Button>
      <span className="text-muted-foreground">{t('components.bulkUndo.until', { date: at(undo.until) })}</span>
    </div>
  );
}

/** In the layout, because the button is in toasts, in the result dialog and on several pages. */
export function BulkUndoDialog() {
  const undoing = useBulkResultStore((s) => s.undoing);
  return undoing && <UndoDialog target={undoing} />;
}

function UndoDialog({ target }: { target: BulkUndoRef }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const endUndo = useBulkResultStore((s) => s.endUndo);
  const preview = useQuery({
    queryKey: ['bulk-undo-preview', target],
    queryFn: () => bulkUndoApi.run(target, true),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  // Also after a cancel: the preview may have found that someone else was faster.
  const close = () => {
    endUndo();
    for (const key of ['clients', 'bans', 'client-database-details', 'bulk-undo', 'change-log']) void qc.invalidateQueries({ queryKey: [key] });
  };
  const undo = useMutation({
    mutationFn: () => bulkUndoApi.run(target),
    onSuccess: ({ outcomes }) => {
      close();
      reportBulk(t('components.bulkUndo.title'), t('components.bulkUndo.done', { count: outcomes.length }), outcomes);
    },
    onError: (err) => {
      toast.error(t('components.bulkUndo.failed'), { description: errorReason(err, t) });
      void preview.refetch();
    },
  });

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !undo.isPending) close(); }}>
      <DialogContent data-testid="bulk-undo">
        <DialogHeader>
          <DialogTitle>{t('components.bulkUndo.title')}</DialogTitle>
          <DialogDescription>{t('components.bulkUndo.description')}</DialogDescription>
        </DialogHeader>
        {preview.isLoading && <LoadingSpinner />}
        {preview.error ? <p role="alert" className="text-sm text-destructive">{errorReason(preview.error, t)}</p>
          : preview.data && <BulkPreview outcomes={preview.data.outcomes} />}
        <DialogFooter>
          <Button variant="outline" disabled={undo.isPending} onClick={close}>{t('common.cancel')}</Button>
          <Button
            disabled={undo.isPending || preview.isFetching || !!preview.error || !preview.data?.outcomes.some((o) => o.status === 'ok')}
            onClick={() => undo.mutate()}
          >
            <Undo2 className="h-4 w-4 mr-1" /> {t('components.bulkUndo.undo')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
