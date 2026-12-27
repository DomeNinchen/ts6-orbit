import { useState } from 'react';
import type { ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { CHANNEL_NAME_MAX, GROUP_NAME_MAX } from '@ts6/common';
import type { SnapshotCompareSource, SnapshotGroupKind, SnapshotMigrateCheck, SnapshotMigrateRequest, SnapshotMigrateResult, SnapshotObjectKind, SnapshotRestoreOutcome } from '@ts6/common';
import { ArrowLeft, ArrowRight, ArrowRightLeft, SearchCheck } from 'lucide-react';
import { serversApi } from '@/api/servers.api';
import { useServerStore } from '@/stores/server.store';
import { useServers, useVirtualServers } from '@/hooks/use-servers';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { EmptyState } from '@/components/shared/EmptyState';
import { COMPARE_VIEW, CompareResult } from '@/components/snapshot/CompareResult';
import { ResultView } from '@/components/snapshot/RestoreGroupsDialog';
import { OtherServerPicker, serverLabel, SnapshotFileButton, type OtherServer, type SnapshotFile } from '@/components/snapshot/SnapshotSource';
import { StoredIds, storedIdsKey } from '@/components/snapshot/StoredIds';
import { errorReason } from '@/lib/ts-errors';

const KINDS: SnapshotObjectKind[] = ['serverGroup', 'channelGroup', 'channel'];
const nameMax = (k: SnapshotObjectKind) => (k === 'channel' ? CHANNEL_NAME_MAX : GROUP_NAME_MAX);
const keyOf = (o: SnapshotRestoreOutcome) => `${o.kind}:${o.oldId}`;

/** What was decided for the objects of the source, by keyOf(). */
interface Choices {
  /** Taken names: create it under this one as well. */
  names: Record<string, string>;
  passwords: Record<string, string>;
  /** Channels that deliberately come over without the password they had. */
  open: Record<string, boolean>;
}
const NO_CHOICES: Choices = { names: {}, passwords: {}, open: {} };

/** Its name is taken on the target: it is only created when another name was chosen for it. */
const isTaken = (o: SnapshotRestoreOutcome) => o.status === 'name-taken' || o.createdAs !== undefined;

/** Another virtual server in the selector starts over: it is the target. */
export default function ServerMigration() {
  const { selectedConfigId, selectedSid } = useServerStore();
  const { t } = useTranslation();
  if (!selectedConfigId || !selectedSid) return <EmptyState icon={ArrowRightLeft} title={t('pages.noServerSelected')} description={t('pages.serverStats.selectServerFirst')} />;
  return <MigrationPage key={`${selectedConfigId}:${selectedSid}`} configId={selectedConfigId} sid={Number(selectedSid)} />;
}

function MigrationPage({ configId, sid }: { configId: number; sid: number }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data: servers } = useServers();
  const { data: virtualServers } = useVirtualServers();
  const target = serverLabel(servers, virtualServers, configId, sid);

  const [type, setType] = useState<'server' | 'file'>('server');
  const [other, setOther] = useState<OtherServer | undefined>();
  const [file, setFile] = useState<SnapshotFile | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  // What was checked: its result belongs to this source, whatever the selects show by now.
  const [from, setFrom] = useState<{ source: SnapshotCompareSource; label: string } | null>(null);
  const [preview, setPreview] = useState<SnapshotMigrateResult | null>(null);
  const [choices, setChoices] = useState<Choices>(NO_CHOICES);
  // The other names the preview was made with: below a channel that comes over under another name, its subchannels are new too.
  // null: something else changed what a run would do.
  const [checkedNames, setCheckedNames] = useState<Choices['names'] | null>(NO_CHOICES.names);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<SnapshotMigrateResult | null>(null);
  const [view, setView] = useState(COMPARE_VIEW);
  const outcomes = preview?.outcomes ?? [];

  const compare = useMutation({
    // Two servers, also when one was set up from the other's snapshot and has the same unique id.
    mutationFn: (source: SnapshotCompareSource) => serversApi.compareSnapshot(configId, sid, { source, against: { type: 'live' }, byName: true }),
  });
  /** The source with everything decided so far. */
  const request = (): SnapshotMigrateRequest => {
    const of = (o: SnapshotRestoreOutcome, key = keyOf(o)) => ({
      id: o.oldId,
      ...(choices.names[key] === undefined ? {} : { newName: choices.names[key] }),
      ...(o.kind !== 'channel' ? {} : choices.open[key] ? { noPassword: true } : choices.passwords[key] ? { password: choices.passwords[key] } : {}),
    });
    return {
      source: from!.source,
      groups: outcomes.filter((o) => o.kind !== 'channel' && choices.names[keyOf(o)] !== undefined).map((o) => ({ kind: o.kind as SnapshotGroupKind, ...of(o) })),
      channels: outcomes.filter((o) => o.kind === 'channel').map((o) => of(o)).filter((c) => Object.keys(c).length > 1),
    };
  };
  const check = useMutation({
    mutationFn: (next: { source: SnapshotCompareSource; label: string }) => serversApi.migrateSnapshot(configId, sid, { source: next.source, dryRun: true }),
    onMutate: (next) => { setFrom(next); setPreview(null); setChoices(NO_CHOICES); setCheckedNames(NO_CHOICES.names); setResult(null); compare.reset(); recheck.reset(); run.reset(); setView(COMPARE_VIEW); },
    onSuccess: setPreview,
  });
  const recheck = useMutation({
    mutationFn: (_names: Choices['names']) => serversApi.migrateSnapshot(configId, sid, { ...request(), dryRun: true }),
    onSuccess: (r, names) => { setPreview(r); setCheckedNames(names); },
  });
  const run = useMutation({
    mutationFn: (skipBackup: boolean) => serversApi.migrateSnapshot(configId, sid, { ...request(), skipBackup }),
    onMutate: () => { recheck.reset(); setConfirming(false); },
    onSuccess: (done) => {
      setResult(done);
      queryClient.invalidateQueries({ queryKey: storedIdsKey(configId, sid) });
      compare.mutate(from!.source);
    },
  });
  /** A changed decision also takes "without a backup" away: that button belongs to the run that failed. */
  const choose: typeof setChoices = (next) => { run.reset(); setChoices(next); };

  const source: SnapshotCompareSource | null = type === 'server' ? (other ? { type: 'server', configId: other.configId, sid: other.sid } : null) : file && { type: 'file', snapshot: file.snapshot };
  const label = type === 'server' ? other?.label ?? '' : t('pages.snapshotCompare.fileLabel', { name: file?.name ?? '' });
  const coming = outcomes.filter((o) => {
    const name = choices.names[keyOf(o)];
    return name === undefined ? o.status === 'ready' && !isTaken(o) : o.status === 'ready' || name !== checkedNames?.[keyOf(o)];
  });
  const locked = coming.filter((o) => o.password !== undefined);
  const open = locked.filter((o) => !choices.open[keyOf(o)] && !choices.passwords[keyOf(o)]).length;
  const stale = JSON.stringify(choices.names) !== JSON.stringify(checkedNames);
  const badName = Object.entries(choices.names).some(([k, n]) => n.trim() === '' || [...n.trim()].length > nameMax(k.split(':')[0] as SnapshotObjectKind));
  const busy = check.isPending || recheck.isPending || run.isPending;
  const failed = run.error ?? recheck.error;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" asChild>
          <Link to="/miscellaneous"><ArrowLeft className="h-4 w-4 mr-1" /> {t('nav.items.miscellaneous')}</Link>
        </Button>
        <h1 className="text-xl font-semibold">{t('pages.serverMigration.title')}</h1>
      </div>
      <p className="text-sm text-muted-foreground max-w-3xl">{t('pages.serverMigration.description')}</p>

      <Section title={t('pages.serverMigration.sourceTitle')}>
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1 w-full sm:w-auto">
            <Label htmlFor="migrate-type">{t('pages.snapshotCompare.sourceType')}</Label>
            <Select value={type} onValueChange={(v) => setType(v as typeof type)} disabled={busy}>
              <SelectTrigger id="migrate-type" className="w-full sm:w-[200px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="server">{t('pages.snapshotCompare.fromServer')}</SelectItem>
                <SelectItem value="file">{t('pages.snapshotCompare.fromFile')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {type === 'server' ? <OtherServerPicker id="migrate" value={other} onChange={setOther} />
            : <SnapshotFileButton id="migrate" file={file} onFile={(f, error) => { setFile(f); setFileError(error); }} />}
        </div>
        {type === 'file' && fileError && <p className="text-xs text-destructive" role="alert">{fileError}</p>}
        <p className="text-sm">{t('pages.serverMigration.target')} <span className="font-medium break-words">{target}</span></p>
        <Button onClick={() => source && check.mutate({ source, label })} disabled={!source || busy} data-testid="migrate-check">
          <SearchCheck className="h-4 w-4 mr-1" /> {t(check.isPending ? 'pages.serverMigration.checking' : 'pages.serverMigration.check')}
        </Button>
        <p className="text-xs text-muted-foreground">{t('pages.serverMigration.checkHint')}</p>
      </Section>

      {check.isError && <p className="text-sm text-destructive" role="alert" data-testid="migrate-error">{errorReason(check.error, t)}</p>}

      {preview && !result && (
        <>
          <Section title={<span className="inline-flex flex-wrap items-center gap-1">{from!.label} <ArrowRight className="h-4 w-4" aria-hidden /> {target}</span>}>
            {preview.check && <CheckView check={preview.check} coming={coming} />}
          </Section>

          <Section title={t('pages.serverMigration.create.title')}>
            {KINDS.map((k) => <NameList key={k} kind={k} items={coming.filter((o) => o.kind === k)} all={outcomes} />)}
            <NameTaken items={outcomes.filter((o) => isTaken(o) || choices.names[keyOf(o)] !== undefined)} all={outcomes} names={choices.names} checked={checkedNames} disabled={busy}
              onChange={(names) => choose((c) => ({ ...c, names }))} />
            {outcomes.some((o) => o.status === 'skipped') && (
              <details data-testid="migrate-skipped">
                <summary className="cursor-pointer text-sm">{t('pages.serverMigration.create.skipped', { count: outcomes.filter((o) => o.status === 'skipped').length })}</summary>
                <ul className="list-disc pl-5 mt-1 text-xs text-muted-foreground">
                  {outcomes.filter((o) => o.status === 'skipped').map((o) => <li key={keyOf(o)} className="break-words">{pathOf(outcomes, o)}: {t(`pages.snapshotCompare.restore.status.skipped-${o.reason}`)}</li>)}
                </ul>
              </details>
            )}
          </Section>

          {locked.length > 0 && <Passwords items={locked} all={outcomes} choices={choices} onChange={choose} disabled={busy} />}

          {failed && (
            <div className="space-y-2" role="alert" data-testid="migrate-error">
              <p className="text-sm text-destructive">{errorReason(failed, t)}</p>
              {(failed as any).response?.data?.code === 'BACKUP_FAILED' && (
                <Button variant="outline" size="sm" onClick={() => run.mutate(true)} data-testid="migrate-without-backup">{t('pages.serverMigration.withoutBackup')}</Button>
              )}
            </div>
          )}
          <div className="space-y-1">
            {stale ? (
              <Button onClick={() => { run.reset(); recheck.mutate(choices.names); }} disabled={busy || badName} data-testid="migrate-recheck">
                <SearchCheck className="h-4 w-4 mr-1" /> {t(recheck.isPending ? 'pages.serverMigration.checking' : 'pages.serverMigration.recheck')}
              </Button>
            ) : (
              <Button onClick={() => setConfirming(true)} disabled={busy || open > 0 || coming.length === 0} data-testid="migrate-run">
                <ArrowRightLeft className="h-4 w-4 mr-1" /> {t(run.isPending ? 'pages.serverMigration.running' : 'pages.serverMigration.run')}
              </Button>
            )}
            {stale ? <p className="text-xs text-muted-foreground">{t('pages.serverMigration.recheckHint')}</p>
              : open > 0 && <p className="text-xs text-muted-foreground" data-testid="migrate-open">{t('pages.serverMigration.passwords.open', { count: open })}</p>}
            {coming.length === 0 && <p className="text-xs text-muted-foreground">{t('pages.serverMigration.nothing')}</p>}
            {run.isPending && <p className="text-xs text-muted-foreground" role="status">{t('pages.serverMigration.runningHint')}</p>}
          </div>
          <ConfirmDialog open={confirming} onOpenChange={setConfirming} onConfirm={() => run.mutate(false)}
            title={t('pages.serverMigration.confirm.title', { target })} confirmLabel={t('pages.serverMigration.run')}
            description={t('pages.serverMigration.confirm.description', { source: from!.label, target, count: coming.length })} />
        </>
      )}

      {result && (
        <>
          <Section title={t('pages.serverMigration.resultTitle')}><ResultView result={result} /></Section>
          <h2 className="text-base font-semibold">{t('pages.serverMigration.comparison')}</h2>
          {compare.isPending && <p className="text-sm text-muted-foreground">{t('pages.snapshotCompare.comparing')}</p>}
          {compare.isError && <p className="text-sm text-destructive" role="alert">{errorReason(compare.error, t)}</p>}
          {compare.data && <CompareResult result={compare.data} labels={[from!.label, target]} view={view} onView={setView}
            note={result.outcomes.some((o) => o.status === 'created' && o.createdAs) && <p className="text-xs text-muted-foreground">{t('pages.serverMigration.renamedNote')}</p>} />}
        </>
      )}

      <StoredIds configId={configId} sid={sid} onDeleted={() => { run.reset(); setCheckedNames(null); }} />
    </div>
  );
}

function Section({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle className="text-sm font-medium break-words">{title}</CardTitle></CardHeader>
      <CardContent className="space-y-3">{children}</CardContent>
    </Card>
  );
}

/** "Lobby / Team": where a channel sits in the source; a group's name as it is. */
function pathOf(all: SnapshotRestoreOutcome[], o: SnapshotRestoreOutcome, name = o.createdAs ?? o.name): string {
  const parent = o.kind === 'channel' && o.parentOldId ? all.find((p) => p.kind === 'channel' && p.oldId === o.parentOldId) : undefined;
  return parent ? `${pathOf(all, parent)} / ${name}` : name;
}

/** What the connection may not do, and what stays behind. */
function CheckView({ check, coming }: { check: SnapshotMigrateCheck; coming: SnapshotRestoreOutcome[] }) {
  const { t } = useTranslation();
  const left = [
    ['passwords', coming.filter((o) => o.password).length],
    ['members', check.leftOut.members],
    ['channelMembers', check.leftOut.channelMembers],
    ['clientPermissions', check.leftOut.clientPermissions],
    ['icons', check.leftOut.icons],
    ['defaultChannel', coming.filter((o) => o.defaultDropped).length],
  ] as const;
  return (
    <>
      <div className="space-y-1 text-sm" data-testid="migrate-rights">
        <h3 className="font-medium">{t('pages.serverMigration.rights.title')}</h3>
        {check.missingRights.length > 0 && (
          <>
            <p className="text-amber-800 dark:text-amber-500">{t('pages.serverMigration.rights.missing')}</p>
            <ul className="list-disc pl-5 text-xs">
              {check.missingRights.map((r) => (
                <li key={r.perm}><span className="font-mono break-all">{r.perm}</span>{r.perm.startsWith('i_') && ` (${t('pages.serverMigration.rights.value', { need: r.need, has: r.has })})`}</li>
              ))}
            </ul>
          </>
        )}
        {check.rightsUnknown && <p className="text-amber-800 dark:text-amber-500">{t('pages.serverMigration.rights.unknown')}</p>}
        {check.cannotGive.length > 0 && (
          <details data-testid="migrate-cannot-give">
            <summary className="cursor-pointer text-amber-800 dark:text-amber-500">{t('pages.serverMigration.rights.cannotGive', { count: check.cannotGive.length })}</summary>
            <p className="mt-1 text-xs font-mono break-words text-muted-foreground">{check.cannotGive.join(', ')}</p>
          </details>
        )}
        {!check.rightsUnknown && check.missingRights.length + check.cannotGive.length === 0 && <p className="text-xs text-muted-foreground">{t('pages.serverMigration.rights.ok')}</p>}
      </div>
      <div className="space-y-1 text-sm" data-testid="migrate-left-out">
        <h3 className="font-medium">{t('pages.serverMigration.leftOut.title')}</h3>
        <ul className="list-disc pl-5 text-xs text-muted-foreground">
          {left.filter(([, count]) => count > 0).map(([key, count]) => <li key={key}>{t(`pages.serverMigration.leftOut.${key}`, { count })}</li>)}
          <li>{t('pages.serverMigration.leftOut.always')}</li>
        </ul>
      </div>
    </>
  );
}

function NameList({ kind, items, all }: { kind: SnapshotObjectKind; items: SnapshotRestoreOutcome[]; all: SnapshotRestoreOutcome[] }) {
  const { t } = useTranslation();
  const title = t(`pages.serverMigration.create.${kind}`, { count: items.length });
  if (items.length === 0) return <p className="text-sm text-muted-foreground">{title}</p>;
  return (
    <details>
      <summary className="cursor-pointer text-sm">{title}</summary>
      <ul className="list-disc pl-5 mt-1 text-xs text-muted-foreground">
        {items.map((o) => <li key={keyOf(o)} className="break-words">{pathOf(all, o)}</li>)}
      </ul>
    </details>
  );
}

/** Same-named groups and channels on the target: they stay as they are; each can be created next to it under another name. */
function NameTaken({ items, all, names, checked, onChange, disabled }: {
  items: SnapshotRestoreOutcome[]; all: SnapshotRestoreOutcome[]; names: Choices['names']; checked: Choices['names'] | null; onChange: (n: Choices['names']) => void; disabled: boolean;
}) {
  const { t } = useTranslation();
  if (items.length === 0) return null;
  const set = (key: string, name: string | undefined) => {
    const { [key]: _old, ...rest } = names;
    onChange(name === undefined ? rest : { ...rest, [key]: name });
  };
  return (
    <details data-testid="migrate-name-taken">
      <summary className="cursor-pointer text-sm">{t('pages.serverMigration.create.there', { count: items.length })}</summary>
      <p className="text-xs text-muted-foreground mt-1">{t('pages.serverMigration.create.thereHint')}</p>
      <ul className="mt-2 space-y-2 text-sm">
        {items.map((o) => {
          const key = keyOf(o);
          return (
            <li key={key} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="min-w-0 max-w-full break-words">{pathOf(all, o, o.name)} <span className="text-xs text-muted-foreground">{t(`pages.snapshotCompare.kinds.${o.kind}`)}</span></span>
              <span className="flex items-center gap-2">
                <Checkbox id={`other-${key}`} aria-label={`${t('pages.snapshotCompare.restore.otherName')}: ${pathOf(all, o, o.name)}`} checked={names[key] !== undefined} disabled={disabled}
                  onCheckedChange={(v) => set(key, v === true ? `${[...o.name].slice(0, nameMax(o.kind) - 4).join('')} (2)` : undefined)} />
                <Label htmlFor={`other-${key}`} className="text-xs font-normal">{t('pages.snapshotCompare.restore.otherName')}</Label>
              </span>
              {names[key] !== undefined && (
                <Input className="w-full sm:w-64" value={names[key]} maxLength={nameMax(o.kind)} disabled={disabled} onChange={(e) => set(key, e.target.value)}
                  aria-label={`${t('pages.snapshotCompare.restore.newName')}: ${o.name}`} data-testid="migrate-new-name" />
              )}
              {names[key] !== undefined && names[key] === checked?.[key] && o.status === 'name-taken' && <span className="text-xs text-destructive" role="alert">{t('pages.serverMigration.create.alsoTaken')}</span>}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/** TeamSpeak keeps only a hash of a channel password: each channel needs a new one, or comes over deliberately without. */
function Passwords({ items, all, choices, onChange, disabled }: {
  items: SnapshotRestoreOutcome[]; all: SnapshotRestoreOutcome[]; choices: Choices; onChange: (f: (c: Choices) => Choices) => void; disabled: boolean;
}) {
  const { t } = useTranslation();
  const [common, setCommon] = useState('');
  return (
    <Section title={t('pages.serverMigration.passwords.title')}>
      <p className="text-xs text-muted-foreground">{t('pages.serverMigration.passwords.description')}</p>
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1 w-full sm:w-64">
          <Label htmlFor="migrate-pw-all" className="text-xs">{t('pages.serverMigration.passwords.common')}</Label>
          <Input id="migrate-pw-all" type="password" autoComplete="new-password" value={common} disabled={disabled} onChange={(e) => setCommon(e.target.value)} />
        </div>
        <Button variant="outline" disabled={disabled || common === ''} data-testid="migrate-pw-apply"
          onClick={() => onChange((c) => ({ ...c, passwords: { ...c.passwords, ...Object.fromEntries(items.filter((o) => !c.open[keyOf(o)]).map((o) => [keyOf(o), common])) } }))}>
          {t('pages.serverMigration.passwords.apply')}
        </Button>
      </div>
      <ul className="space-y-3">
        {items.map((o) => {
          const key = keyOf(o);
          return (
            <li key={key} className="space-y-1" data-testid="migrate-password">
              <Label htmlFor={`pw-${key}`} className="text-xs break-words">{pathOf(all, o)}</Label>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <Input id={`pw-${key}`} className="w-full sm:w-64" type="password" autoComplete="new-password" disabled={disabled || choices.open[key]} value={choices.open[key] ? '' : choices.passwords[key] ?? ''}
                  onChange={(e) => onChange((c) => ({ ...c, passwords: { ...c.passwords, [key]: e.target.value } }))} />
                <span className="flex items-center gap-2">
                  <Checkbox id={`open-${key}`} aria-label={`${t('pages.serverMigration.passwords.without')}: ${pathOf(all, o)}`} checked={!!choices.open[key]} disabled={disabled} onCheckedChange={(v) => onChange((c) => ({ ...c, open: { ...c.open, [key]: v === true } }))} />
                  <Label htmlFor={`open-${key}`} className="text-xs font-normal">{t('pages.serverMigration.passwords.without')}</Label>
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
