import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { ServerTemplateFile } from '@ts6/common';
import type { LibraryTemplate } from '@/api/bots.api';
import { packagesApi } from '@/api/library.api';
import { PACKAGES, usePackage } from '@/hooks/use-packages';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { NameFields } from '@/components/templates/NameFields';
import { PackageEditor } from '@/components/templates/PackageEditor';
import { layoutOf, sameNames } from '@/lib/package-layout';
import { errorReason } from '@/lib/ts-errors';

type Loaded = LibraryTemplate & { template: ServerTemplateFile };
const startOf = (base: Loaded) => ({ base, name: base.name, description: base.description ?? '', layout: layoutOf(base.template) });

/** A package to look at and to change; nothing is stored before Save. */
export function EditPackage({ entry, onClose }: { entry: LibraryTemplate; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data, error } = usePackage(entry);
  // Keeps what it was made from: a package that is loaded again in the meantime takes no change away.
  const [draft, setDraft] = useState<ReturnType<typeof startOf> | null>(null);
  const [leaving, setLeaving] = useState(false);
  const shown = draft ?? (data && startOf(data));
  const text = (d: ReturnType<typeof startOf>) => JSON.stringify([d.name.trim(), d.description, d.layout]);
  const changed = draft !== null && text(draft) !== text(startOf(draft.base));

  const nameOf = new Map(shown?.base.template.channels.map((c) => [c.ref, c.fields.channel_name]));
  const clash = !!shown && sameNames(shown.layout.channels, (ref) => nameOf.get(ref)!).size > 0;

  const save = useMutation({
    mutationFn: ({ base, name, description, layout }: ReturnType<typeof startOf>) => packagesApi.update(base.id, { name: name.trim(), description, layout, version: base.version }),
    onSuccess: ({ name, version }) => {
      toast.success(t('pages.templates.packages.saved', { name, version }));
      void qc.invalidateQueries({ queryKey: PACKAGES });
      onClose();
    },
    onError: async (err: any) => {
      const outdated = err?.response?.data?.code === 'PACKAGE_CHANGED';
      toast.error(t('pages.templates.packages.saveFailed'), { description: `${errorReason(err, t)}${outdated ? ` ${t('pages.templates.packages.reloaded')}` : ''}` });
      if (!outdated) return;
      await qc.invalidateQueries({ queryKey: PACKAGES });
      setDraft(null);
    },
  });
  const close = () => {
    if (save.isPending) return;
    if (changed) setLeaving(true); else onClose();
  };

  return (
    <Dialog open onOpenChange={(o) => { if (!o) close(); }}>
      <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto" data-testid="package-editor">
        <DialogHeader>
          <DialogTitle className="break-words">{shown?.base.name ?? entry.name} <span className="font-normal text-muted-foreground">v{shown?.base.version ?? entry.version}</span></DialogTitle>
          <DialogDescription>{t('pages.templates.packages.editor.hint')}</DialogDescription>
        </DialogHeader>
        {error && !data && <LoadError error={error} />}
        {!shown && !error && <p className="text-xs text-muted-foreground">{t('common.loading')}</p>}
        {shown && (
          <>
            <NameFields value={shown} onChange={(v) => setDraft({ ...shown, ...v })} />
            <PackageEditor file={shown.base.template} layout={shown.layout} onChange={(layout) => setDraft({ ...shown, layout })} />
          </>
        )}
        <DialogFooter className="sticky -bottom-6 -mx-6 -mb-6 border-t border-border bg-popover px-6 py-3">
          <Button variant="outline" onClick={close} disabled={save.isPending}>{t(changed ? 'common.cancel' : 'common.close')}</Button>
          <Button onClick={() => shown && save.mutate(shown)} disabled={!changed || clash || !shown?.name.trim() || save.isPending} data-testid="package-editor-save">{t(save.isPending ? 'common.saving' : 'common.save')}</Button>
        </DialogFooter>
        <ConfirmDialog open={leaving} onOpenChange={setLeaving} destructive onConfirm={onClose}
          title={t('pages.templates.packages.leave.title')} description={t('pages.templates.packages.leave.description')} confirmLabel={t('pages.templates.packages.leave.confirm')} />
      </DialogContent>
    </Dialog>
  );
}
