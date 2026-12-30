import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { BanCheckResult, ClientDbProfile } from '@ts6/common';
import { Download, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { UncheckedBans } from '@/components/shared/UncheckedBans';
import {
  buildExportFile, defaultDelimiter, downloadExport, exportFilename, formatExportDate,
  type CsvDelimiter, type ExportColumn, type ExportDateFormat, type ExportEncoding, type ExportFormat,
} from '@/lib/client-database-export';
import { errorReason } from '@/lib/ts-errors';

type ExportScope = 'selected' | 'visible' | 'loaded' | 'database';

const FORMATS: ExportFormat[] = ['csv', 'html', 'json'];
const ENCODINGS: ExportEncoding[] = ['utf8-bom', 'utf8', 'utf16le'];
const DELIMITERS: { value: CsvDelimiter; key: string }[] = [
  { value: ',', key: 'comma' }, { value: ';', key: 'semicolon' }, { value: '\t', key: 'tab' },
];
const DATE_FORMATS: ExportDateFormat[] = ['iso-local', 'iso-utc', 'locale', 'unix'];

interface ClientDbExportDialogProps {
  /** Mounted only while the dialog is open. */
  sid: number;
  /** What the current column view shows, ready to export (headers translated, group columns included). */
  columns: ExportColumn<ClientDbProfile>[];
  selected: ClientDbProfile[];
  /** Every row the table shows, across its pages, after the text filter and the sort. */
  visible: ClientDbProfile[];
  loaded: ClientDbProfile[];
  /** Profiles in the whole database. */
  total: number;
  /** Reads every block that is still missing, reporting how many profiles are loaded, and returns them all. Stops early when asked. */
  loadWholeDatabase: (onProgress: (loaded: number) => void, shouldStop: () => boolean) => Promise<ClientDbProfile[]>;
  /** Asks for the ban list and checks these profiles against it, for the column "Banned". */
  checkBansNow: (rows: ClientDbProfile[], signal: AbortSignal) => Promise<BanCheckResult>;
  onClose: () => void;
}

export function ClientDbExportDialog({
  sid, columns, selected, visible, loaded, total, loadWholeDatabase, checkBansNow, onClose,
}: ClientDbExportDialogProps) {
  const { t, i18n } = useTranslation();
  const [format, setFormat] = useState<ExportFormat>('csv');
  const [encoding, setEncoding] = useState<ExportEncoding>('utf8-bom');
  const [delimiter, setDelimiter] = useState<CsvDelimiter>(() => defaultDelimiter(i18n.language));
  const [dateFormat, setDateFormat] = useState<ExportDateFormat>('iso-local');
  const [scope, setScope] = useState<ExportScope>(selected.length > 0 ? 'selected' : 'visible');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  /** The bans that the column "Banned" of the finished file leaves out; the dialog then stays open to say so. */
  const [leftOut, setLeftOut] = useState<BanCheckResult>();
  const stop = useRef<AbortController>(undefined);

  const closeLabel = leftOut ? 'common.close' : 'common.cancel';
  const counts: Record<ExportScope, number> = { selected: selected.length, visible: visible.length, loaded: loaded.length, database: total };
  const sampleSeconds = Math.floor(Date.now() / 1000);

  const run = async () => {
    setBusy(true);
    setLeftOut(undefined);
    stop.current = new AbortController();
    const { signal } = stop.current;
    try {
      let rows: ClientDbProfile[];
      if (scope === 'database') {
        rows = await loadWholeDatabase((n) => setProgress(n), () => signal.aborted);
        if (signal.aborted) return;
      } else {
        rows = scope === 'selected' ? selected : scope === 'visible' ? visible : loaded;
      }
      let exported = columns;
      let bans: BanCheckResult | undefined;
      if (columns.some((c) => c.key === 'banned')) {
        // Neither the ban list nor the check has to be waited for once somebody pressed Stop.
        const stopped = new Promise<undefined>((resolve) => { signal.addEventListener('abort', () => resolve(undefined)); });
        bans = await Promise.race([checkBansNow(rows, signal), stopped]);
        if (!bans) return;
        const { matches } = bans;
        const banned = new Set(rows.filter((_, i) => matches[i].length > 0));
        exported = columns.map((c) => (c.key === 'banned' ? { ...c, value: (p) => banned.has(p) } : c));
      }
      const options = { format, encoding, delimiter, dateFormat, locale: i18n.language };
      const file = buildExportFile(rows, exported, options, {
        title: t('pages.clientDatabase.export.htmlTitle'),
        subtitle: t('pages.clientDatabase.export.htmlSubtitle', {
          sid, count: rows.length, date: new Date().toLocaleString(i18n.language),
        }),
        lang: i18n.language,
      });
      downloadExport(file, exportFilename(sid, format));
      toast.success(t('pages.clientDatabase.export.done', { count: rows.length }));
      if (bans && (bans.unchecked.length > 0 || bans.untried.length > 0)) setLeftOut(bans);
      else onClose();
    } catch (err) {
      toast.error(t('pages.clientDatabase.export.failed'), { description: errorReason(err, t) });
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const cancel = () => {
    stop.current?.abort();
    if (!busy) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) cancel(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('pages.clientDatabase.export.title')}</DialogTitle>
          <DialogDescription>{t('pages.clientDatabase.export.columnsHint', { columns: columns.map((c) => c.header).join(', ') })}</DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label className="text-xs">{t('pages.clientDatabase.export.format')}</Label>
            <Select value={format} onValueChange={(v) => setFormat(v as ExportFormat)} disabled={busy}>
              <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                {FORMATS.map((f) => <SelectItem key={f} value={f}>{t(`pages.clientDatabase.export.formats.${f}`)}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label className="text-xs">{t('pages.clientDatabase.export.encoding')}</Label>
            <Select value={format === 'json' ? 'utf8' : encoding} onValueChange={(v) => setEncoding(v as ExportEncoding)} disabled={busy || format === 'json'}>
              <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                {ENCODINGS.map((e) => <SelectItem key={e} value={e}>{t(`pages.clientDatabase.export.encodings.${e}`)}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {format === 'csv' && (
            <div>
              <Label className="text-xs">{t('pages.clientDatabase.export.delimiter')}</Label>
              <Select value={delimiter} onValueChange={(v) => setDelimiter(v as CsvDelimiter)} disabled={busy}>
                <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {DELIMITERS.map((d) => <SelectItem key={d.key} value={d.value}>{t(`pages.clientDatabase.export.delimiters.${d.key}`)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          )}
          <div>
            <Label className="text-xs">{t('pages.clientDatabase.export.dateFormat')}</Label>
            <Select value={dateFormat} onValueChange={(v) => setDateFormat(v as ExportDateFormat)} disabled={busy}>
              <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                {DATE_FORMATS.map((f) => (
                  <SelectItem key={f} value={f}>
                    {t(`pages.clientDatabase.export.dateFormats.${f}`)} - {String(formatExportDate(sampleSeconds, f, i18n.language))}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="col-span-2">
            <Label className="text-xs">{t('pages.clientDatabase.export.scope')}</Label>
            <Select value={scope} onValueChange={(v) => setScope(v as ExportScope)} disabled={busy}>
              <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                {(['selected', 'visible', 'loaded', 'database'] as ExportScope[]).map((s) => (
                  <SelectItem key={s} value={s} disabled={s === 'selected' && selected.length === 0}>
                    {t(`pages.clientDatabase.export.scopes.${s}`, { count: counts[s] })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {scope === 'database' && loaded.length < total && (
              <p className="mt-1 text-xs text-muted-foreground">{t('pages.clientDatabase.export.databaseHint')}</p>
            )}
          </div>
        </div>
        {format === 'json' && <p className="text-xs text-muted-foreground">{t('pages.clientDatabase.export.jsonNote')}</p>}
        <UncheckedBans bans={leftOut?.unchecked} untried={leftOut?.untried.length} />

        <DialogFooter>
          {busy && progress !== null && (
            <span className="mr-auto flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('pages.clientDatabase.export.loading', { loaded: progress, total })}
            </span>
          )}
          <Button variant="outline" onClick={cancel}>{t(busy ? 'pages.clientDatabase.stop' : closeLabel)}</Button>
          <Button onClick={run} disabled={busy || counts[scope] === 0}>
            {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Download className="h-4 w-4 mr-1" />}
            {t('pages.clientDatabase.export.run')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
