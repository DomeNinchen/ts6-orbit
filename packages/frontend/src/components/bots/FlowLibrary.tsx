import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Download, FileUp, Rocket } from 'lucide-react';
import { flowLibraryApi, type LibraryTemplate } from '@/api/bots.api';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';
import { LibraryList } from '@/components/templates/LibraryList';
import { errorReason } from '@/lib/ts-errors';

/**
 * "My templates" in the template dialog (#556), and on the page Templates: the instance's library. Deploying (admin, like an import) hands the
 * stored file to the import dialog; download gives the same file an export would; delete is the creator's or an admin's.
 */
export function FlowLibraryTab({ onDeploy }: { onDeploy?: (file: string, name: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const fileInput = useRef<HTMLInputElement>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['flow-library'] });
  const failed = (title: string) => (err: any) => toast.error(t(title), { description: errorReason(err, t) });

  const takeFile = useMutation({
    mutationFn: async (file: File) => flowLibraryApi.saveFile(await file.text()),
    onSuccess: (e) => { toast.success(t('components.flowLibrary.saved', { name: e.name, version: e.version })); void refresh(); },
    onError: failed('components.flowLibrary.saveFailed'),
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
      <LibraryList queryKey={['flow-library']} list={flowLibraryApi.list} remove={flowLibraryApi.delete} empty={t('components.flowLibrary.empty')}
        confirmDelete={(name) => t('components.flowLibrary.confirmDelete', { name })}
        actions={(e) => <>
          {isAdmin && onDeploy && (
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => withFile(e, (file) => onDeploy(file, e.name))}>
              <Rocket className="h-3.5 w-3.5 mr-1" /> {t('components.flowLibrary.deploy')}
            </Button>
          )}
          <Button variant="ghost" size="icon" className="h-7 w-7" title={t('components.flowTemplates.download')} aria-label={t('components.flowTemplates.download')} onClick={() => download(e)}>
            <Download className="h-3.5 w-3.5" />
          </Button>
        </>} />
      {!isAdmin && onDeploy && <p className="text-[10px] text-muted-foreground">{t('components.flowLibrary.deployAdminOnly')}</p>}
    </div>
  );
}
