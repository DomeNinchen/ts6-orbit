import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PackageSaveRequest } from '@ts6/common';
import { useCreatePackage } from '@/hooks/use-packages';
import { NameFields } from '@/components/templates/NameFields';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

/** Stores what was put together for a deploy as a new package. */
export function SaveAsPackage({ content, onClose, onFailed }: { content: PackageSaveRequest; onClose: () => void; onFailed: (error: unknown) => void }) {
  const { t } = useTranslation();
  const [head, setHead] = useState({ name: '', description: '' });
  const save = useCreatePackage(onClose, onFailed);
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !save.isPending) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('pages.templates.deploy.saveAs.button')}</DialogTitle>
          <DialogDescription>{t('pages.templates.deploy.saveAs.hint')}</DialogDescription>
        </DialogHeader>
        <NameFields value={head} onChange={setHead} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={save.isPending}>{t('common.cancel')}</Button>
          <Button onClick={() => save.mutate({ ...content, name: head.name.trim(), description: head.description })} disabled={save.isPending || !head.name.trim()}>{t(save.isPending ? 'common.saving' : 'common.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
