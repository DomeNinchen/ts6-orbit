import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Download, FileUp, Rocket, Trash2 } from 'lucide-react';
import { flowLibraryApi, type LibraryTemplate } from '@/api/bots.api';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { UserSentence } from '@/components/shared/UserAvatar';
import { errorReason } from '@/lib/ts-errors';

/**
 * "My templates" in the template dialog (#556): the instance's library. Deploying (admin, like an import) hands the
 * stored file to the import dialog; download gives the same file an export would; delete is the creator's or an admin's.
 */
export function FlowLibraryTab({ onDeploy }: { onDeploy: (file: string, name: string) => void }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const me = useAuthStore((s) => s.user);
  const isAdmin = me?.role === 'admin';
  const fileInput = useRef<HTMLInputElement>(null);
  const [toDelete, setToDelete] = useState<LibraryTemplate | null>(null);
  const { data: entries, isLoading, error } = useQuery({ queryKey: ['flow-library'], queryFn: flowLibraryApi.list });
  const refresh = () => qc.invalidateQueries({ queryKey: ['flow-library'] });
  const failed = (title: string) => (err: any) => toast.error(t(title), { description: errorReason(err, t) });

  const takeFile = useMutation({
    mutationFn: async (file: File) => flowLibraryApi.saveFile(await file.text()),
    onSuccess: (e) => { toast.success(t('components.flowLibrary.saved', { name: e.name, version: e.version })); void refresh(); },
    onError: failed('components.flowLibrary.saveFailed'),
  });
  const remove = useMutation({
    mutationFn: (e: LibraryTemplate) => flowLibraryApi.delete(e.id),
    onSuccess: () => { toast.success(t('components.flowLibrary.deleted')); setToDelete(null); void refresh(); },
    onError: failed('components.flowLibrary.deleteFailed'),
  });
  const withFile = (e: LibraryTemplate, use: (file: string) => void) =>
    flowLibraryApi.get(e.id).then((full) => use(full.file), failed('components.flowLibrary.loadFailed'));
  const download = (e: LibraryTemplate) => withFile(e, (file) => {
    const { id, version } = JSON.parse(file);
    const url = URL.createObjectURL(new Blob([file], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${id}-${version}.ts6flow.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  return (
    <div className="space-y-3 pb-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs text-muted-foreground flex-1 min-w-48">{t('components.flowLibrary.hint')}</p>
        {isAdmin && <>
          <input ref={fileInput} type="file" accept=".json,application/json" className="hidden" aria-hidden tabIndex={-1}
            onChange={(ev) => { const f = ev.target.files?.[0]; ev.target.value = ''; if (f) takeFile.mutate(f); }} />
          <Button variant="outline" size="sm" onClick={() => fileInput.current?.click()} disabled={takeFile.isPending}>
            <FileUp className="h-4 w-4 mr-1" /> {t('components.flowLibrary.takeFile')}
          </Button>
        </>}
      </div>
      {isLoading && <p className="text-xs text-muted-foreground">{t('common.loading')}</p>}
      {error && !entries && <LoadError error={error} />}
      {entries?.length === 0 && <p className="text-xs text-muted-foreground">{t('components.flowLibrary.empty')}</p>}
      <ul className="space-y-2">
        {entries?.map((e) => (
          <li key={e.id} className="rounded-lg border border-border bg-card/50 p-3 flex flex-wrap items-start gap-2">
            <LibraryEntryInfo entry={e} />
            <div className="flex items-center gap-1">
              {isAdmin && (
                <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => withFile(e, (file) => onDeploy(file, e.name))}>
                  <Rocket className="h-3.5 w-3.5 mr-1" /> {t('components.flowLibrary.deploy')}
                </Button>
              )}
              <Button variant="ghost" size="icon" className="h-7 w-7" title={t('components.flowTemplates.download')} aria-label={t('components.flowTemplates.download')} onClick={() => download(e)}>
                <Download className="h-3.5 w-3.5" />
              </Button>
              {(isAdmin || e.createdById === me?.id) && (
                <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive hover:text-destructive" title={t('common.delete')} aria-label={t('common.delete')}
                  onClick={() => setToDelete(e)}>
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      <ConfirmDialog open={toDelete !== null} onOpenChange={(o) => { if (!o) setToDelete(null); }} destructive loading={remove.isPending}
        title={t('components.flowLibrary.deleteTitle')} description={t('components.flowLibrary.confirmDelete', { name: toDelete?.name ?? '' })}
        confirmLabel={t('common.delete')} onConfirm={() => toDelete && remove.mutate(toDelete)} />
      {!isAdmin && entries && entries.length > 0 && <p className="text-[10px] text-muted-foreground">{t('components.flowLibrary.deployAdminOnly')}</p>}
    </div>
  );
}

/** Name, version, description, creator and date of a library entry (flows and music bots). */
export function LibraryEntryInfo({ entry: e }: { entry: LibraryTemplate }) {
  const { t, i18n } = useTranslation();
  return (
    <div className="min-w-0 flex-1">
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
