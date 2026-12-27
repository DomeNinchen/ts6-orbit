import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Trash2 } from 'lucide-react';
import { serversApi } from '@/api/servers.api';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { Pager } from '@/components/connection-journal/table-parts';
import { errorReason } from '@/lib/ts-errors';

const PAGE_SIZE = 10;
export const storedIdsKey = (configId: number, sid: number) => ['restored-ids', configId, sid];

/** Which new ids restored and transferred groups and channels got on this virtual server; nothing expires, so they can be deleted here. */
export function StoredIds({ configId, sid, onDeleted }: { configId: number; sid: number; onDeleted: () => void }) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const { data, error } = useQuery({ queryKey: storedIdsKey(configId, sid), queryFn: () => serversApi.restoredIds(configId, sid) });
  const [page, setPage] = useState(1);
  const [deleting, setDeleting] = useState<number[] | null>(null);
  const remove = useMutation({
    mutationFn: (ids: number[]) => serversApi.deleteRestoredIds(configId, sid, ids),
    onSuccess: (_r, ids) => {
      setDeleting(null);
      setPage(1);
      onDeleted();
      toast.success(t('pages.serverMigration.stored.deleted', { count: ids.length }));
    },
    onError: (err) => toast.error(errorReason(err, t)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: storedIdsKey(configId, sid) }),
  });
  if (error && !data) return <LoadError error={error} />;
  if (!data) return null;
  return (
    <Card data-testid="stored-ids">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium">{t('pages.serverMigration.stored.title')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">{t('pages.serverMigration.stored.description')}</p>
        {data.length === 0 ? <p className="text-sm text-muted-foreground">{t('pages.serverMigration.stored.empty')}</p> : (
          <>
            <ul className="divide-y divide-border/50 text-sm">
              {data.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((r) => (
                <li key={r.id} className="flex items-center gap-2 py-2" data-testid="stored-id">
                  <div className="min-w-0 flex-1">
                    <p className="break-words">
                      <span className="font-medium">{r.name}</span>{' '}
                      <span className="text-xs text-muted-foreground">{t(`pages.snapshotCompare.kinds.${r.kind}`)} · #{r.oldId} → #{r.newId}</span>
                    </p>
                    <p className="text-xs text-muted-foreground break-words">
                      {[r.fromOtherServer && t('pages.serverMigration.stored.from', { name: r.sourceName || '?' }), new Date(r.createdAt).toLocaleString(i18n.language), r.createdBy].filter(Boolean).join(' · ')}
                      {!r.exists && <span className="text-amber-800 dark:text-amber-500"> · {t('pages.serverMigration.stored.gone')}</span>}
                    </p>
                  </div>
                  <Button variant="ghost" size="icon" onClick={() => setDeleting([r.id])} aria-label={t('pages.serverMigration.stored.deleteOne', { name: r.name })}>
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </li>
              ))}
            </ul>
            <Pager page={page} pageSize={PAGE_SIZE} total={data.length} onPage={setPage} countText={t('pages.serverMigration.stored.count', { count: data.length })}
              extra={<Button variant="outline" size="sm" onClick={() => setDeleting(data.map((r) => r.id))} data-testid="stored-delete-all">{t('pages.serverMigration.stored.deleteAll')}</Button>} />
          </>
        )}
        <ConfirmDialog open={deleting !== null} onOpenChange={(open) => { if (!open) setDeleting(null); }} destructive loading={remove.isPending}
          title={t('pages.serverMigration.stored.deleteTitle', { count: deleting?.length ?? 0 })} description={t('pages.serverMigration.stored.deleteDescription')}
          confirmLabel={t('common.delete')} onConfirm={() => remove.mutate(deleting!)} />
      </CardContent>
    </Card>
  );
}
