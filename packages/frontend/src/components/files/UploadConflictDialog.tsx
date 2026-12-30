import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { useServerLabel } from '@/hooks/use-servers';
import { useServerStore } from '@/stores/server.store';
import { useTransfers } from '@/stores/transfers.store';

/** "That file is already there - replace it?", for whichever upload is waiting on the answer. */
export function UploadConflictDialog() {
  const { t } = useTranslation();
  const conflictId = useTransfers((state) => state.conflictId);
  const upload = useTransfers((state) => state.uploads.find((item) => item.id === state.conflictId));
  const { selectedConfigId, selectedSid } = useServerStore();
  const serverLabel = useServerLabel();
  // It may have been started before the switch to the server whose files stand behind the question.
  const elsewhere = upload && (upload.configId !== selectedConfigId || upload.sid !== selectedSid);
  const resolveConflict = useTransfers((state) => state.resolveConflict);
  const [applyToAll, setApplyToAll] = useState(false);

  // Each new question starts unticked - "for all" is a decision made on purpose
  useEffect(() => {
    if (conflictId) setApplyToAll(false);
  }, [conflictId]);

  return (
    <Dialog open={!!conflictId} onOpenChange={(open) => { if (!open) resolveConflict('skip', false); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('pages.files.conflict.title')}</DialogTitle>
          <DialogDescription>{t('pages.files.conflict.description', { name: upload?.name })}</DialogDescription>
          {elsewhere && <p className="text-sm font-medium">{serverLabel({ serverConfigId: upload.configId, virtualServerId: upload.sid })}</p>}
        </DialogHeader>
        <div className="flex items-center gap-2">
          <Checkbox id="upload-conflict-all" checked={applyToAll} onCheckedChange={(value) => setApplyToAll(value === true)} />
          <Label htmlFor="upload-conflict-all" className="text-xs">{t('pages.files.conflict.applyToAll')}</Label>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => resolveConflict('skip', applyToAll)}>
            {t('pages.files.conflict.skip')}
          </Button>
          <Button onClick={() => resolveConflict('overwrite', applyToAll)}>
            {t('pages.files.conflict.overwrite')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
