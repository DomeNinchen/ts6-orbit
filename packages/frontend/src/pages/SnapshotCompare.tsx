import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router';
import { SNAPSHOT_RESET_EXCLUDED_FIELDS } from '@ts6/common';
import type { SnapshotBackupSource, SnapshotCompareResult, SnapshotCompareSource, SnapshotObjectDiff, SnapshotObjectKind, SnapshotResetChoice } from '@ts6/common';
import { serversApi } from '@/api/servers.api';
import { useServerStore } from '@/stores/server.store';
import { useServers, useVirtualServers } from '@/hooks/use-servers';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { EmptyState } from '@/components/shared/EmptyState';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { ArrowLeft, GitCompare, RotateCcw, Undo2 } from 'lucide-react';
import { RestoreGroupsDialog, type RestoreTarget } from '@/components/snapshot/RestoreGroupsDialog';
import { ResetDialog } from '@/components/snapshot/ResetDialog';
import { COMPARE_VIEW, CompareResult } from '@/components/snapshot/CompareResult';
import { OtherServerPicker, serverLabel, SnapshotFileButton, type OtherServer, type SnapshotFile } from '@/components/snapshot/SnapshotSource';
import { errorReason } from '@/lib/ts-errors';

/** Groups and channels: what can be brought back or set back from the snapshot. */
const isRestorable = (o: SnapshotObjectDiff): o is SnapshotObjectDiff & { kind: SnapshotObjectKind } => ['serverGroup', 'channelGroup', 'channel'].includes(o.kind);
const canSetBack = (o: SnapshotObjectDiff) => isRestorable(o) && (o.perms.length > 0 || o.fields.some((f) => !SNAPSHOT_RESET_EXCLUDED_FIELDS.includes(f.field)));

type SideType = 'backup' | 'file' | 'live' | 'server';
interface Side {
  type: SideType;
  backup: string;
  other?: OtherServer;
  file: SnapshotFile | null;
  fileError: string | null;
}

/** Another virtual server in the selector starts over: a result must never be restored to a server it is not from. */
export default function SnapshotCompare() {
  const { selectedConfigId, selectedSid } = useServerStore();
  return <ComparePage key={`${selectedConfigId}:${selectedSid}`} />;
}

function ComparePage() {
  const { t, i18n } = useTranslation();
  const { selectedConfigId, selectedSid } = useServerStore();
  const [params] = useSearchParams();
  // ?backup=<kind>/<name> (from the Backups page) puts that backup on the "before" side; ?with=server
  // (from the Miscellaneous page) puts this server next to another one.
  const twoServers = params.get('with') === 'server';
  const [before, setBefore] = useState<Side>({ type: twoServers ? 'live' : 'backup', backup: params.get('backup') ?? '', file: null, fileError: null });
  const [after, setAfter] = useState<Side>({ type: twoServers ? 'server' : 'live', backup: '', file: null, fileError: null });
  const [view, setView] = useState(COMPARE_VIEW);
  // The column headings of the result, fixed when it was asked for.
  const [labels, setLabels] = useState<[string, string]>(['', '']);
  // The sides of the result shown: restoring takes groups from its "before" snapshot into the live server.
  const [ran, setRan] = useState<{ source: SnapshotCompareSource; against: SnapshotCompareSource } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [restoring, setRestoring] = useState<RestoreTarget[] | null>(null);
  // Rows of objects that still exist, ticked to be set back: `${kind}:${id}:${perm|field}:${key}`.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [resetting, setResetting] = useState<SnapshotResetChoice[] | null>(null);

  const { data: servers } = useServers();
  const { data: virtualServers } = useVirtualServers();
  const sources = useQuery({
    queryKey: ['snapshot-compare-sources', selectedConfigId, selectedSid],
    queryFn: () => serversApi.snapshotCompareSources(selectedConfigId!, selectedSid!),
    enabled: !!selectedConfigId && !!selectedSid,
  });

  const compare = useMutation({
    mutationFn: (body: { source: SnapshotCompareSource; against: SnapshotCompareSource }) => serversApi.compareSnapshot(selectedConfigId!, selectedSid!, body),
    onSuccess: () => setView((v) => ({ ...v, page: 1 })),
  });

  // From a "deleted" notice: ?backup=…&select=kind:id,… compares that backup with the server at once
  // and ticks the deleted objects that are still missing.
  const autoRan = useRef(false);
  useEffect(() => {
    const select = params.get('select');
    const b = sources.data?.find((s) => `${s.kind}/${s.name}` === params.get('backup'));
    if (autoRan.current || !select || !b) return;
    autoRan.current = true;
    const body = { source: { type: 'backup' as const, kind: b.kind, name: b.name }, against: { type: 'live' as const } };
    setLabels([t('pages.snapshotCompare.backupLabel', { time: new Date(b.createdAt).toLocaleString(i18n.language) }), t('pages.snapshotCompare.liveNow')]);
    setRan(body);
    compare.mutate(body, {
      onSuccess: (r) => setSelected(new Set(select.split(',').filter((k) => r.objects.some((o) => o.status === 'removed' && `${o.kind}:${o.id}` === k)))),
    });
  }, [sources.data, params, compare, t, i18n.language]);

  if (!selectedConfigId || !selectedSid) {
    return <EmptyState icon={GitCompare} title={t('pages.noServerSelected')} description={t('pages.serverStats.selectServerFirst')} />;
  }

  const date = (iso: string) => new Date(iso).toLocaleString(i18n.language);
  const backupOf = (side: Side) => sources.data?.find((s) => `${s.kind}/${s.name}` === side.backup);
  const sourceOf = (side: Side): SnapshotCompareSource | null => {
    if (side.type === 'live') return { type: 'live' };
    if (side.type === 'server') return side.other ? { type: 'server', configId: side.other.configId, sid: side.other.sid } : null;
    if (side.type === 'file') return side.file ? { type: 'file', snapshot: side.file.snapshot } : null;
    const b = backupOf(side);
    return b ? { type: 'backup', kind: b.kind, name: b.name } : null;
  };
  const labelOf = (side: Side): string => side.type === 'live' ? (after.type === 'server' ? serverLabel(servers, virtualServers, selectedConfigId, selectedSid) : t('pages.snapshotCompare.liveNow'))
    : side.type === 'server' ? side.other?.label ?? ''
    : side.type === 'file' ? t('pages.snapshotCompare.fileLabel', { name: side.file?.name ?? '' })
    : t('pages.snapshotCompare.backupLabel', { time: backupOf(side) ? date(backupOf(side)!.createdAt) : '' });

  const source = sourceOf(before);
  const against = sourceOf(after);
  const sameSide = before.type === 'live' && after.type === 'live';
  const run = () => {
    if (!source || !against || sameSide) return;
    setLabels([labelOf(before), labelOf(after)]);
    setRan({ source, against });
    setSelected(new Set());
    setPicked(new Set());
    compare.mutate({ source, against });
  };
  // Groups that are only in the snapshot, compared with the live server: these can be brought back.
  const canRestore = (o: SnapshotObjectDiff) => ran?.against.type === 'live' && ran.source.type !== 'live' && o.status === 'removed' && isRestorable(o);
  const keyOf = (o: { kind: string; id: number }) => `${o.kind}:${o.id}`;
  const toggle = (o: SnapshotObjectDiff) => setSelected((s) => {
    const next = new Set(s);
    if (next.has(keyOf(o))) next.delete(keyOf(o)); else next.add(keyOf(o));
    return next;
  });
  // Objects that still exist and differ: single rows can be set back.
  const byName = compare.data?.matchedBy === 'name';
  // Setting back goes by id, so only with a snapshot of this very server.
  const canReset = (o: SnapshotObjectDiff) => !byName && ran?.against.type === 'live' && ran.source.type !== 'live' && o.status === 'changed' && canSetBack(o);
  const togglePick = (key: string) => setPicked((s) => {
    const next = new Set(s);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const openReset = () => {
    const byObject = new Map<string, SnapshotResetChoice>();
    for (const key of picked) {
      const [k, id, item, ...rest] = key.split(':');
      const name = rest.join(':');
      const choice = byObject.get(`${k}:${id}`) ?? { kind: k as SnapshotObjectKind, id: Number(id), perms: [], fields: [] };
      (item === 'perm' ? choice.perms! : choice.fields!).push(name);
      byObject.set(`${k}:${id}`, choice);
    }
    setResetting([...byObject.values()]);
  };
  const openRestore = () => setRestoring((compare.data?.objects ?? []).filter(isRestorable).filter((o) => canRestore(o) && selected.has(keyOf(o)))
    .map((o): RestoreTarget => ({ kind: o.kind, id: o.id })));
  // A backup named in the link that this virtual server's list does not have (another server selected).
  const linkedMissing = before.type === 'backup' && !!before.backup && !!sources.data && !backupOf(before);

  const result: SnapshotCompareResult | undefined = compare.data;
  const pickerProps = { backups: sources.data, date };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" asChild>
          {params.get('backup')
            ? <Link to="/backups"><ArrowLeft className="h-4 w-4 mr-1" /> {t('nav.items.backups')}</Link>
            : <Link to="/miscellaneous"><ArrowLeft className="h-4 w-4 mr-1" /> {t('nav.items.miscellaneous')}</Link>}
        </Button>
        <h1 className="text-xl font-semibold">{t('pages.snapshotCompare.title')}</h1>
      </div>
      <p className="text-sm text-muted-foreground max-w-3xl">{t('pages.snapshotCompare.description')}</p>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium">{t('pages.snapshotCompare.whatToCompare')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <SidePicker id="snapshot" title={t(after.type === 'server' ? 'pages.snapshotCompare.sideFirst' : 'pages.snapshotCompare.sideBefore')} side={before} onChange={setBefore} {...pickerProps} />
          {linkedMissing && <p className="text-xs text-destructive" role="alert">{t('pages.snapshotCompare.linkedMissing')}</p>}
          <SidePicker id="snapshot-against" title={t(after.type === 'server' ? 'pages.snapshotCompare.sideSecond' : 'pages.snapshotCompare.sideAfter')} side={after} onChange={setAfter} allowServer {...pickerProps} />
          {(before.type === 'backup' || after.type === 'backup') && sources.data?.length === 0 && (
            <p className="text-xs text-muted-foreground">{t('pages.snapshotCompare.noBackups')}</p>
          )}
          {sources.error && !sources.data && <LoadError error={sources.error} />}
          <Button onClick={run} disabled={!source || !against || sameSide || compare.isPending} data-testid="snapshot-compare-run">
            <GitCompare className="h-4 w-4 mr-1" /> {compare.isPending ? t('pages.snapshotCompare.comparing') : t('pages.snapshotCompare.compare')}
          </Button>
          {sameSide && <p className="text-xs text-muted-foreground">{t('pages.snapshotCompare.sameSide')}</p>}
          <p className="text-xs text-muted-foreground">{t(after.type === 'server' ? 'pages.snapshotCompare.scopeServers' : 'pages.snapshotCompare.scope')}</p>
        </CardContent>
      </Card>

      {compare.isError && (
        <p className="text-sm text-destructive" role="alert" data-testid="snapshot-compare-error">{errorReason(compare.error, t)}</p>
      )}

      {result && (
        <CompareResult result={result} labels={labels} view={view} onView={setView}
          note={byName && ran?.against.type !== 'server' && (
            <p className="text-xs text-amber-800 dark:text-amber-500" data-testid="foreign-note">{t('pages.snapshotCompare.foreign')}</p>
          )}
          actions={(
            <>
              {result.objects.some(canRestore) && (
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/20 p-2 text-sm" data-testid="restore-bar">
                  <span className="text-muted-foreground">{t('pages.snapshotCompare.restore.hint')}</span>
                  <Button size="sm" onClick={openRestore} disabled={selected.size === 0} data-testid="restore-open">
                    <RotateCcw className="h-4 w-4 mr-1" /> {t('pages.snapshotCompare.restore.open', { count: selected.size })}
                  </Button>
                </div>
              )}
              {result.objects.some(canReset) && (
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/20 p-2 text-sm" data-testid="reset-bar">
                  <span className="text-muted-foreground">{t('pages.snapshotCompare.reset.hint')}</span>
                  <Button size="sm" onClick={openReset} disabled={picked.size === 0} data-testid="reset-open">
                    <Undo2 className="h-4 w-4 mr-1" /> {t('pages.snapshotCompare.reset.open', { count: picked.size })}
                  </Button>
                </div>
              )}
            </>
          )}
          selectOf={(o) => (canRestore(o) ? { checked: selected.has(keyOf(o)), onChange: () => toggle(o) } : undefined)}
          pickOf={(o) => (canReset(o) ? { has: (item, key) => picked.has(`${keyOf(o)}:${item}:${key}`), toggle: (item, key) => togglePick(`${keyOf(o)}:${item}:${key}`) } : undefined)} />
      )}

      {resetting && ran && (
        <ResetDialog configId={selectedConfigId} sid={selectedSid} source={ran.source} items={resetting}
          onClose={(changed) => {
            setResetting(null);
            if (changed) { setPicked(new Set()); compare.mutate(ran); }
          }} />
      )}

      {restoring && ran && (
        <RestoreGroupsDialog configId={selectedConfigId} sid={selectedSid} source={ran.source} targets={restoring}
          onClose={(changed) => {
            setRestoring(null);
            // Show the server as it is now: restored groups are no longer "removed".
            if (changed) { setSelected(new Set()); compare.mutate(ran); }
          }} />
      )}
    </div>
  );
}

/** One side of the comparison: the server as it is now, a backup or a file, on the "after" side also another server. */
function SidePicker({ id, title, side, onChange, allowServer, backups, date }: {
  id: string;
  title: string;
  side: Side;
  onChange: (s: Side) => void;
  allowServer?: boolean;
  backups: SnapshotBackupSource[] | undefined;
  date: (iso: string) => string;
}) {
  const { t } = useTranslation();
  return (
    <fieldset className="space-y-1" data-testid={`${id}-side`}>
      <legend className="text-xs font-medium text-muted-foreground mb-1">{title}</legend>
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1 w-full sm:w-auto">
          <Label htmlFor={`${id}-source-type`}>{t('pages.snapshotCompare.sourceType')}</Label>
          <Select value={side.type} onValueChange={(v) => onChange({ ...side, type: v as SideType })}>
            <SelectTrigger id={`${id}-source-type`} className="w-full sm:w-[200px]"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="live">{t('pages.snapshotCompare.fromLive')}</SelectItem>
              <SelectItem value="backup">{t('pages.snapshotCompare.fromBackup')}</SelectItem>
              <SelectItem value="file">{t('pages.snapshotCompare.fromFile')}</SelectItem>
              {allowServer && <SelectItem value="server">{t('pages.snapshotCompare.fromServer')}</SelectItem>}
            </SelectContent>
          </Select>
        </div>
        {side.type === 'backup' && (
          <div className="space-y-1 w-full sm:w-auto">
            <Label htmlFor={`${id}-backup`}>{t('pages.snapshotCompare.backup')}</Label>
            <Select value={side.backup} onValueChange={(v) => onChange({ ...side, backup: v })} disabled={!backups?.length}>
              <SelectTrigger id={`${id}-backup`} className="w-full sm:w-[340px]"><SelectValue placeholder={t('pages.snapshotCompare.pickBackup')} /></SelectTrigger>
              <SelectContent>
                {backups?.map((s) => (
                  <SelectItem key={`${s.kind}/${s.name}`} value={`${s.kind}/${s.name}`}>
                    {date(s.createdAt)} · {t(`pages.backups.kind.${s.kind}`, { defaultValue: s.kind })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {side.type === 'server' && <OtherServerPicker id={id} value={side.other} onChange={(other) => onChange({ ...side, other })} />}
        {side.type === 'file' && (
          <SnapshotFileButton id={id} file={side.file} onFile={(file, fileError) => onChange({ ...side, file, fileError })} />
        )}
      </div>
      {side.type === 'file' && side.fileError && <p className="text-xs text-destructive" role="alert">{side.fileError}</p>}
    </fieldset>
  );
}

