import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Trash2 } from 'lucide-react';
import type { LibraryTemplate } from '@/api/bots.api';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { UserSentence } from '@/components/shared/UserAvatar';
import { errorReason } from '@/lib/ts-errors';

/** What can be done with the ticked entries; `clear` takes the ticks away. */
export type BulkActions = (chosen: LibraryTemplate[], clear: () => void) => ReactNode;

/** The entries of one kind of the template library. Every kind has its own `queryKey`; deleting is the creator's or an admin's. */
export function LibraryList({ queryKey, list, remove, empty, confirmDelete, actions, bulk }: {
  queryKey: readonly unknown[];
  list: () => Promise<LibraryTemplate[]>;
  remove: (id: number) => Promise<unknown>;
  empty: string;
  confirmDelete: (name: string) => string;
  /** The buttons of an entry before the one that deletes it. */
  actions?: (entry: LibraryTemplate) => ReactNode;
  /** With it the entries can be ticked. */
  bulk?: BulkActions;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const me = useAuthStore((s) => s.user);
  const [toDelete, setToDelete] = useState<LibraryTemplate | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<number>>(new Set());
  const { data: entries, isLoading, error } = useQuery({ queryKey, queryFn: list });
  const chosen = entries?.filter((e) => ticked.has(e.id)) ?? [];
  const tick = (id: number, on: boolean) => setTicked((old) => { const next = new Set(old); if (on) next.add(id); else next.delete(id); return next; });
  const deletion = useMutation({
    mutationFn: (e: LibraryTemplate) => remove(e.id),
    onSuccess: () => { toast.success(t('components.flowLibrary.deleted')); setToDelete(null); void qc.invalidateQueries({ queryKey }); },
    onError: (err) => toast.error(t('components.flowLibrary.deleteFailed'), { description: errorReason(err, t) }),
  });

  return (
    <>
      {isLoading && <p className="text-xs text-muted-foreground">{t('common.loading')}</p>}
      {error && !entries && <LoadError error={error} />}
      {entries?.length === 0 && <p className="text-xs text-muted-foreground">{empty}</p>}
      {bulk && !!entries?.length && (
        <div className="mb-2 flex flex-wrap items-center gap-2 pl-3">
          <Checkbox id="library-tick-all" checked={chosen.length === entries.length || (chosen.length > 0 && 'indeterminate')} onCheckedChange={(v) => setTicked(new Set(v === true ? entries.map((e) => e.id) : []))} />
          <Label htmlFor="library-tick-all" className="mr-2 text-xs font-normal">{t('common.selectAll')}</Label>
          {bulk(chosen, () => setTicked(new Set()))}
        </div>
      )}
      <ul className="space-y-2">
        {entries?.map((e) => (
          <li key={e.id} data-testid="library-entry" className="rounded-lg border border-border bg-card/50 p-3 flex flex-wrap items-start gap-2">
            {bulk && <Checkbox aria-label={`${t('common.select')}: ${e.name}`} checked={ticked.has(e.id)} onCheckedChange={(v) => tick(e.id, v === true)} />}
            <LibraryEntryInfo entry={e} />
            <div className="flex items-center gap-1">
              {actions?.(e)}
              {(me?.role === 'admin' || e.createdById === me?.id) && (
                <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive hover:text-destructive" title={t('common.delete')} aria-label={t('common.delete')} onClick={() => setToDelete(e)}>
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      <ConfirmDialog open={toDelete !== null} onOpenChange={(o) => { if (!o) setToDelete(null); }} destructive loading={deletion.isPending}
        title={t('components.flowLibrary.deleteTitle')} description={confirmDelete(toDelete?.name ?? '')}
        confirmLabel={t('common.delete')} onConfirm={() => toDelete && deletion.mutate(toDelete)} />
    </>
  );
}

/** Name, version, description, creator and date of an entry. */
function LibraryEntryInfo({ entry: e }: { entry: LibraryTemplate }) {
  const { t, i18n } = useTranslation();
  return (
    <div className="min-w-0 flex-1 basis-40">
      <p className="text-xs font-medium break-words">{e.name} <span className="text-muted-foreground font-normal">v{e.version}</span></p>
      {e.description && <p className="text-[10px] text-muted-foreground line-clamp-2 mt-0.5 break-words">{e.description}</p>}
      <p className="text-[10px] text-muted-foreground mt-0.5">
        <UserSentence
          avatar={e.userAvatar}
          name={e.createdByName ?? t('components.flowLibrary.unknownUser')}
          text={(name) => t('components.flowLibrary.byOn', { name, date: new Date(e.updatedAt).toLocaleDateString(i18n.language) })}
        />
      </p>
    </div>
  );
}
