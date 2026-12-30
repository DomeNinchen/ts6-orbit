import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Download, Upload } from 'lucide-react';
import { RANK_DATA_FILE_NAME_MAX, RANK_DATA_ROWS_MAX, type RankDataImportBody, type RankDataImportMode, type RankDataImportStatus, type RankDataRow } from '@ts6/common';
import { rankSystemApi } from '@/api/rank-system.api';
import { defaultDelimiter, downloadExport } from '@/lib/client-database-export';
import { parseRankData, rankDataCsv, rankDataJson, RankFileError } from '@/lib/rank-data-file';
import { toastError } from '@/lib/toast-error';
import { errorReason } from '@/lib/ts-errors';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';

const hoursText = (h: number) => h.toLocaleString(undefined, { maximumFractionDigits: 2 });
const STATUS_BADGE: Record<RankDataImportStatus, 'success' | 'default' | 'secondary' | 'warning'> = { new: 'success', changed: 'default', unchanged: 'secondary', unknown: 'warning' };

/** Export and import of the counted times (#706), next to the ranking. */
export function RankDataFile({ configId, sid }: { configId: number; sid: number }) {
  const { t, i18n } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; rows: RankDataRow[] } | null>(null);

  const save = useMutation({
    mutationFn: async (format: 'csv' | 'json') => ({ format, data: await rankSystemApi.exportData(configId, sid) }),
    onSuccess: ({ format, data }) => {
      if (!data.rows.length) { toast.info(t('pages.ranks.ranking.empty')); return; }
      const bytes = format === 'csv' ? rankDataCsv(data.rows, defaultDelimiter(i18n.language)) : rankDataJson(data.rows);
      const blob = new Blob([bytes], { type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json' });
      downloadExport({ blob, extension: format }, `rank-data-server-${sid}-${new Date().toLocaleDateString('sv')}.${format}`);
      toast.success(t('pages.ranks.file.exported', { count: data.rows.length }), data.withoutUid ? { description: t('pages.ranks.file.withoutUid', { count: data.withoutUid }) } : undefined);
    },
    onError: toastError,
  });

  const pick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try { setFile({ name: f.name.slice(0, RANK_DATA_FILE_NAME_MAX), rows: parseRankData(await f.text()) }); } catch (err) {
      if (err instanceof RankFileError) toast.error(t(`pages.ranks.file.problems.${err.problem}`, { line: err.line, max: RANK_DATA_ROWS_MAX }));
      else toastError(err);
    }
  };

  return (
    <div className="flex flex-wrap gap-2">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" disabled={save.isPending}><Download className="mr-1.5 h-4 w-4" aria-hidden />{t('pages.ranks.file.export')}</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => save.mutate('csv')}>{t('pages.ranks.file.csv')}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => save.mutate('json')}>{t('pages.ranks.file.json')}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button variant="outline" size="sm" onClick={() => input.current?.click()}><Upload className="mr-1.5 h-4 w-4" aria-hidden />{t('pages.ranks.file.import')}</Button>
      <input ref={input} type="file" accept=".csv,.json,text/csv,application/json" hidden onChange={pick} data-testid="rank-data-file" />
      {file && <ImportDialog configId={configId} sid={sid} file={file} onClose={() => setFile(null)} />}
    </div>
  );
}

function ImportDialog({ configId, sid, file, onClose }: { configId: number; sid: number; file: { name: string; rows: RankDataRow[] }; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [mode, setMode] = useState<RankDataImportMode>('replace');
  const body: RankDataImportBody = { mode, fileName: file.name, rows: file.rows };
  const previewQ = useQuery({ queryKey: ['rank-data-import', configId, sid, file, mode], queryFn: () => rankSystemApi.importDataPreview(configId, sid, body), staleTime: 0, gcTime: 0, refetchOnWindowFocus: false });
  const run = useMutation({
    mutationFn: () => rankSystemApi.importData(configId, sid, body),
    onSuccess: ({ counts, groupsFollow }) => {
      const parts = [counts.unknown && t('pages.ranks.file.leftOut', { count: counts.unknown }), groupsFollow && t('pages.ranks.file.groupsFollow', { count: groupsFollow })];
      toast.success(t('pages.ranks.file.imported', { count: counts.new + counts.changed }), { description: parts.filter(Boolean).join(' ') || undefined });
      for (const key of ['rank-members', 'rank-system', 'rank-history']) qc.invalidateQueries({ queryKey: [key, configId, sid] });
      onClose();
    },
    onError: toastError,
  });
  const p = previewQ.data;
  const shown = p?.rows.length ?? 0;
  const total = p ? p.counts.new + p.counts.changed + p.counts.unchanged + p.counts.unknown : 0;

  return (
    <ConfirmDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t('pages.ranks.file.title')}
      description={<span className="break-words">{t('pages.ranks.file.description', { file: file.name })}</span>}
      confirmLabel={t('pages.ranks.file.confirm')}
      loading={run.isPending}
      confirmDisabled={!p || p.counts.new + p.counts.changed === 0}
      onConfirm={() => run.mutate()}
    >
      <div className="min-w-0 space-y-3 text-sm">
        <div className="space-y-1.5">
          <Label htmlFor="rank-file-mode">{t('pages.ranks.file.mode')}</Label>
          <Select value={mode} onValueChange={(v) => setMode(v as RankDataImportMode)}>
            <SelectTrigger id="rank-file-mode" aria-describedby="rank-file-mode-hint"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="replace">{t('pages.ranks.file.replace')}</SelectItem>
              <SelectItem value="add">{t('pages.ranks.file.add')}</SelectItem>
            </SelectContent>
          </Select>
          <p id="rank-file-mode-hint" className="text-muted-foreground">{t(`pages.ranks.file.${mode}Hint`)}</p>
        </div>
        {previewQ.isLoading && <p className="text-muted-foreground">{t('pages.ranks.file.checking')}</p>}
        {previewQ.isError && <p role="alert" className="text-destructive">{errorReason(previewQ.error, t)}</p>}
        {p && (
          <>
            <div className="flex flex-wrap gap-1.5" data-testid="rank-import-counts">
              {(['new', 'changed', 'unchanged', 'unknown'] as const).map((s) => <Badge key={s} variant={STATUS_BADGE[s]}>{t(`pages.ranks.file.status.${s}`)}: {p.counts[s]}</Badge>)}
              {p.counts.duplicates > 0 && <Badge variant="warning">{t('pages.ranks.file.duplicates')}: {p.counts.duplicates}</Badge>}
            </div>
            {p.counts.unknown > 0 && <p className="text-muted-foreground">{t('pages.ranks.file.unknownHint')}</p>}
            {p.counts.duplicates > 0 && <p className="text-muted-foreground">{t('pages.ranks.file.duplicatesHint')}</p>}
            {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- an area that scrolls has to take the focus, or the keyboard cannot scroll it */}
            <div className="relative max-h-60 overflow-auto rounded-md border border-border" tabIndex={0} role="region" aria-label={t('pages.ranks.file.preview')}>
              <table className="w-full min-w-[26rem] text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted-foreground">
                    <th className="px-2 py-1 font-normal">{t('pages.ranks.ranking.client')}</th>
                    <th className="px-2 font-normal">{t('pages.ranks.file.result')}</th>
                    <th className="px-2 text-right font-normal">{t('pages.ranks.file.inFile')}</th>
                    <th className="px-2 text-right font-normal">{t('pages.ranks.file.now')}</th>
                    <th className="px-2 text-right font-normal">{t('pages.ranks.file.after')}</th>
                  </tr>
                </thead>
                <tbody>
                  {p.rows.map((r) => (
                    <tr key={r.uid} className="border-t border-border">
                      <td className="max-w-[10rem] px-2 py-1">
                        <span className="block truncate" title={r.uid}>{r.nickname || r.uid}</span>
                        {r.status === 'unknown' && r.nickname && <span className="block truncate font-mono text-xs text-muted-foreground" title={r.uid}>{r.uid}</span>}
                      </td>
                      <td className="px-2">
                        {t(`pages.ranks.file.status.${r.status}`)}
                        {r.times > 1 && <span className="block text-xs text-muted-foreground">{t('pages.ranks.file.times', { count: r.times })}</span>}
                      </td>
                      {[r.fileHours, r.currentHours, r.afterHours].map((h, i) => <td key={i} className="whitespace-nowrap px-2 text-right tabular-nums">{h === null ? '–' : `${hoursText(h)} h`}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {total > shown && <p className="text-xs text-muted-foreground">{t('pages.ranks.import.more', { count: total - shown })}</p>}
          </>
        )}
      </div>
    </ConfirmDialog>
  );
}
