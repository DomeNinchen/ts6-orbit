import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { PackagePlus } from 'lucide-react';
import type { LibraryTemplate } from '@/api/bots.api';
import { packagesApi } from '@/api/library.api';
import { PACKAGES, usePackages } from '@/hooks/use-packages';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { errorReason } from '@/lib/ts-errors';

const NEW = 'new';

/** The button of a library list that puts what is ticked there into a package (#714), and its dialog. */
export function AddToPackage({ entries, onAdded }: { entries: LibraryTemplate[]; onAdded: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: packages, error } = usePackages();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState(NEW);
  const [name, setName] = useState('');
  const add = useMutation({
    mutationFn: () => {
      const entryIds = entries.map((e) => e.id);
      return target === NEW ? packagesApi.create({ name: name.trim(), entryIds }) : packagesApi.update(Number(target), { entryIds });
    },
    onSuccess: (r) => {
      toast.success(t('pages.templates.packages.add.done', { name: r.name }));
      void qc.invalidateQueries({ queryKey: PACKAGES });
      onAdded();
      if (r.entries.every((e) => e.status === 'added')) setOpen(false);
    },
    onError: (err) => toast.error(t('pages.templates.packages.saveFailed'), { description: errorReason(err, t) }),
  });
  const start = () => { add.reset(); setTarget(NEW); setName(''); setOpen(true); };

  return (
    <>
      <Button variant="outline" size="sm" onClick={start} disabled={entries.length === 0} data-testid="add-to-package">
        <PackagePlus className="h-3.5 w-3.5 mr-1" /> {t('pages.templates.packages.add.button')}
      </Button>
      <Dialog open={open} onOpenChange={(o) => { if (!o && !add.isPending) setOpen(false); }}>
        <DialogContent className="max-h-[85vh] overflow-y-auto" data-testid="add-to-package-dialog">
          <DialogHeader>
            <DialogTitle>{t('pages.templates.packages.add.button')}</DialogTitle>
            <DialogDescription>{t('pages.templates.packages.add.hint')}</DialogDescription>
          </DialogHeader>
          {add.data ? (['replaced', 'skipped'] as const).map((status) => {
            const names = add.data.entries.filter((e) => e.status === status);
            return names.length > 0 && (
              <div key={status} className="space-y-1 text-sm">
                <p>{t(`pages.templates.packages.add.${status}`)}</p>
                <Names entries={names} />
              </div>
            );
          }) : (
            <>
              <Names entries={entries} />
              {error && !packages && <LoadError error={error} />}
              <div>
                <Label htmlFor="add-package" className="text-xs">{t('pages.templates.packages.one')}</Label>
                <Select value={target} onValueChange={setTarget} disabled={add.isPending}>
                  <SelectTrigger id="add-package"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NEW}>{t('pages.templates.packages.new')}</SelectItem>
                    {packages?.map((p) => <SelectItem key={p.id} value={String(p.id)}>{p.name} v{p.version}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              {target === NEW && (
                <div>
                  <Label htmlFor="add-package-name" className="text-xs">{t('common.name')}</Label>
                  <Input id="add-package-name" value={name} maxLength={100} disabled={add.isPending} onChange={(e) => setName(e.target.value)} />
                </div>
              )}
            </>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={add.isPending}>{t(add.data ? 'common.close' : 'common.cancel')}</Button>
            {!add.data && <Button onClick={() => add.mutate()} disabled={add.isPending || (target === NEW && !name.trim())}>{t(add.isPending ? 'common.saving' : 'common.add')}</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function Names({ entries }: { entries: Array<{ id: number; name: string }> }) {
  return (
    <ul className="max-h-40 overflow-auto rounded-md border border-border px-3 py-2 text-sm">
      {entries.map((e) => <li key={e.id} className="break-words">{e.name}</li>)}
    </ul>
  );
}
