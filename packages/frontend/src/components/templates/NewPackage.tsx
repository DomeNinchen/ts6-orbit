import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { SearchCheck } from 'lucide-react';
import type { ServerTemplateExport, ServerTemplateFile } from '@ts6/common';
import { packagesApi } from '@/api/library.api';
import { serversApi } from '@/api/servers.api';
import { PACKAGES } from '@/hooks/use-packages';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { OtherServer } from '@/components/snapshot/SnapshotSource';
import { NameFields } from '@/components/templates/NameFields';
import { Option, TemplateFileButton, type TemplateFile } from '@/components/templates/TemplateParts';
import { errorReason } from '@/lib/ts-errors';

const STARTS = ['empty', 'server', 'file'] as const;

/** A new package: empty, from the selected virtual server, or from a file. `noServer`: why there is no server to take. */
export function NewPackage({ server, noServer, onClose }: { server: OtherServer | null; noServer?: string; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [head, setHead] = useState({ name: '', description: '' });
  const [start, setStart] = useState<typeof STARTS[number]>('empty');
  const [withServer, setWithServer] = useState(false);
  const [file, setFile] = useState<TemplateFile | null>(null);
  const nameAfter = (template: ServerTemplateFile | null) => setHead((h) => (h.name.trim() || typeof template?.name !== 'string' ? h : { ...h, name: template.name }));

  const read = useMutation({
    mutationFn: () => serversApi.exportTemplate(server!.configId, server!.sid, withServer),
    onSuccess: (r) => nameAfter(r.template),
  });
  const template = { empty: null, server: read.data?.template, file: file?.template }[start];
  const save = useMutation({
    mutationFn: () => packagesApi.create({ name: head.name.trim(), description: head.description, ...(template ? { file: template } : {}) }),
    onSuccess: ({ name, version }) => {
      toast.success(t('pages.templates.packages.saved', { name, version }));
      void qc.invalidateQueries({ queryKey: PACKAGES });
      onClose();
    },
    onError: (err) => toast.error(t('pages.templates.packages.saveFailed'), { description: errorReason(err, t) }),
  });
  const busy = read.isPending || save.isPending;

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !save.isPending) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto" data-testid="new-package-dialog">
        <DialogHeader>
          <DialogTitle>{t('pages.templates.packages.new')}</DialogTitle>
          <DialogDescription>{t('pages.templates.packages.start.hint')}</DialogDescription>
        </DialogHeader>
        <NameFields value={head} onChange={setHead} />
        <div>
          <Label htmlFor="package-start" className="text-xs">{t('pages.templates.packages.start.label')}</Label>
          <Select value={start} onValueChange={(v) => setStart(v as typeof start)} disabled={busy}>
            <SelectTrigger id="package-start"><SelectValue /></SelectTrigger>
            <SelectContent>
              {STARTS.map((s) => <SelectItem key={s} value={s} disabled={s === 'server' && !server}>{t(`pages.templates.packages.start.${s}`)}</SelectItem>)}
            </SelectContent>
          </Select>
          {!server && <p className="mt-1 text-xs text-muted-foreground">{t('pages.templates.packages.start.noServer', { reason: noServer })}</p>}
        </div>
        {start === 'server' && server && (
          <div className="space-y-3">
            <p className="text-sm">{t('pages.serverTemplates.create.from')} <span className="font-medium break-words">{server.label}</span></p>
            <Option id="package-with-server" label={t('pages.serverTemplates.create.withServer')} checked={withServer} disabled={busy} onChange={(v) => { setWithServer(v); read.reset(); }} />
            <Button variant="outline" onClick={() => read.mutate()} disabled={busy} data-testid="package-read-server">
              <SearchCheck className="h-4 w-4 mr-1" /> {t(read.isPending ? 'pages.templates.packages.start.reading' : 'pages.templates.packages.start.read')}
            </Button>
            {read.isError && <p className="text-sm text-destructive break-words" role="alert">{errorReason(read.error, t)}</p>}
          </div>
        )}
        {start === 'file' && <TemplateFileButton id="package" file={file} disabled={busy} onFile={(f) => { setFile(f); nameAfter(f.template); }} />}
        {template && <Contents template={template} />}
        {start === 'server' && read.data && <LeftOut leftOut={read.data.leftOut} />}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={save.isPending}>{t('common.cancel')}</Button>
          <Button onClick={() => save.mutate()} disabled={busy || !head.name.trim() || (start !== 'empty' && !template)} data-testid="new-package-save">{t(save.isPending ? 'common.saving' : 'common.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Of a file nobody has checked yet: a list it should have may be missing. */
function Contents({ template }: { template: ServerTemplateFile }) {
  const { t } = useTranslation();
  const parts = [
    ...(['serverGroups', 'channelGroups', 'channels', 'musicBots', 'flows'] as const).map((key) => t(`pages.serverTemplates.contents.${key}`, { count: template[key]?.length ?? 0 })),
    ...(template.server ? [t('pages.serverTemplates.contents.server')] : []),
  ];
  return <p className="text-sm">{t('pages.serverTemplates.contents.title')} {parts.join(', ')}</p>;
}

function LeftOut({ leftOut }: { leftOut: ServerTemplateExport['leftOut'] }) {
  const { t } = useTranslation();
  const { flows, ...counts } = leftOut;
  return (
    <div className="space-y-1 text-sm" data-testid="package-left-out">
      <h3 className="font-medium">{t('pages.serverTemplates.leftOut.title')}</h3>
      <ul className="list-disc pl-5 text-xs text-muted-foreground">
        {Object.entries(counts).filter(([, count]) => count > 0).map(([key, count]) => <li key={key}>{t(`pages.serverTemplates.leftOut.${key}`, { count })}</li>)}
        {flows.map((f) => <li key={f.name} className="break-words">{t('pages.serverTemplates.leftOut.flow', { name: f.name, reason: f.reason })}</li>)}
        <li>{t('pages.serverTemplates.leftOut.always')}</li>
      </ul>
      <p className="text-xs text-muted-foreground">{t('pages.serverTemplates.leftOut.texts')}</p>
    </div>
  );
}
