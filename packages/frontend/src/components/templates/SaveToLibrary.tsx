import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Bookmark } from 'lucide-react';
import { BULK_MAX } from '@ts6/common';
import type { SnapshotObjectKind } from '@ts6/common';
import { objectLibraryApi } from '@/api/library.api';
import { useAuthStore } from '@/stores/auth.store';
import { useServerStore } from '@/stores/server.store';
import { useServers, useVirtualServers } from '@/hooks/use-servers';
import { serverLabel } from '@/components/snapshot/SnapshotSource';
import { reportBulk } from '@/components/shared/BulkResultDialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { errorReason } from '@/lib/ts-errors';

/** The button of a group or channel page that puts what is ticked there into the template library (#714), and its dialog. */
export function SaveToLibrary({ kind, targets, onSaved }: { kind: SnapshotObjectKind; targets: () => Array<{ id: number; name: string }>; onSaved: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const allowed = useAuthStore((s) => s.can('permissions.edit'));
  const { selectedConfigId, selectedSid } = useServerStore();
  const { data: servers } = useServers();
  const { data: virtualServers } = useVirtualServers();
  const [chosen, setChosen] = useState<Array<{ id: number; name: string }> | null>(null);
  const [description, setDescription] = useState('');
  const [replace, setReplace] = useState(false);
  const save = useMutation({
    mutationFn: (objects: Array<{ id: number; name: string }>) => objectLibraryApi.save(kind, {
      serverConfigId: selectedConfigId!, virtualServerId: Number(selectedSid), ids: objects.map((o) => o.id), description, replace,
    }),
    onSuccess: ({ outcomes }, objects) => {
      // One that is not in TeamSpeak's snapshot has no name in the answer.
      const named = outcomes.map((o) => ({ ...o, name: objects.find((c) => c.id === o.id)?.name ?? o.name }));
      reportBulk(t('components.objectLibrary.button'), t('components.objectLibrary.saved', { count: outcomes.length }), named);
      void qc.invalidateQueries({ queryKey: ['object-library', kind] });
      setChosen(null);
      onSaved();
    },
    onError: (err) => toast.error(t('components.flowLibrary.saveFailed'), { description: errorReason(err, t) }),
  });
  if (!allowed) return null;
  const open = () => {
    setChosen(targets());
    setDescription(t('components.objectLibrary.from', { server: serverLabel(servers, virtualServers, selectedConfigId!, Number(selectedSid)) }));
    setReplace(false);
  };

  return (
    <>
      <Button variant="outline" size="sm" onClick={open}>
        <Bookmark className="h-3.5 w-3.5 mr-1" /> {t('components.objectLibrary.button')}
      </Button>
      <Dialog open={chosen !== null} onOpenChange={(o) => { if (!o && !save.isPending) setChosen(null); }}>
        <DialogContent className="max-h-[85vh] overflow-y-auto" data-testid="save-to-library">
          <DialogHeader>
            <DialogTitle>{t('components.objectLibrary.button')}</DialogTitle>
            <DialogDescription>{t(`components.objectLibrary.hint.${kind}`)} {t('components.objectLibrary.notSaved')}</DialogDescription>
          </DialogHeader>
          <ul className="max-h-40 overflow-auto rounded-md border border-border px-3 py-2 text-sm">
            {chosen?.map((o) => <li key={o.id} className="break-words">{o.name}</li>)}
          </ul>
          {(chosen?.length ?? 0) > BULK_MAX && <p role="alert" className="text-sm text-destructive">{t('components.objectLibrary.tooMany', { max: BULK_MAX })}</p>}
          <div>
            <Label htmlFor="library-description" className="text-xs">{t('common.description')}</Label>
            <Textarea id="library-description" rows={2} maxLength={2000} value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
          <div className="flex items-start gap-2">
            <Checkbox id="library-replace" className="mt-0.5" checked={replace} onCheckedChange={(v) => setReplace(v === true)} />
            <Label htmlFor="library-replace" className="font-normal">{t('components.objectLibrary.replace')}</Label>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setChosen(null)} disabled={save.isPending}>{t('common.cancel')}</Button>
            <Button onClick={() => chosen && save.mutate(chosen)} disabled={save.isPending || (chosen?.length ?? 0) > BULK_MAX}>{t(save.isPending ? 'common.saving' : 'common.save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
