import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import type { ServerTemplateApplyRequest, ServerTemplateApplyResult, ServerTemplateChange, ServerTemplateFlowOutcome, ServerTemplateMusicBotOutcome } from '@ts6/common';
import { ClipboardCheck, SearchCheck } from 'lucide-react';
import { serversApi } from '@/api/servers.api';
import { usePackage, usePackages } from '@/hooks/use-packages';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { changeValue } from '@/components/snapshot/ResetDialog';
import { ResultView } from '@/components/snapshot/RestoreGroupsDialog';
import type { OtherServer } from '@/components/snapshot/SnapshotSource';
import { NameList, Passwords, RightsView, Section, type PasswordChoices } from '@/components/snapshot/TransferParts';
import { Option, TemplateFileButton, type TemplateFile } from '@/components/templates/TemplateParts';
import { keyOf } from '@/lib/transfer-outcomes';
import { errorReason } from '@/lib/ts-errors';

const KINDS = ['serverGroup', 'channelGroup', 'channel'] as const;

/** Puts a package of the library or a template file onto an empty virtual server: check first, then a backup and the run. */
export function ApplyTemplate({ server: { configId, sid, label: target } }: { server: OtherServer }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data: packages } = usePackages();
  // One of the two: choosing one takes the other away.
  const [packageId, setPackageId] = useState('');
  const [file, setFile] = useState<TemplateFile | null>(null);
  const pack = packages?.find((p) => String(p.id) === packageId);
  const loaded = usePackage(pack);
  const template = file ? file.template : loaded.data?.template;
  const [options, setOptions] = useState({ server: false, flows: true, musicBots: true });
  const [choices, setChoices] = useState<PasswordChoices>({ passwords: {}, open: {} });
  const [confirming, setConfirming] = useState(false);

  const source = (): ServerTemplateApplyRequest => ({ ...(pack ? { packageId: pack.id } : { template }), ...options });
  const request = (): ServerTemplateApplyRequest => ({
    ...source(),
    channels: locked.filter((o) => choices.open[keyOf(o)] || choices.passwords[keyOf(o)]).map((o) => (choices.open[keyOf(o)] ? { id: o.oldId, noPassword: true } : { id: o.oldId, password: choices.passwords[keyOf(o)] })),
  });
  const check = useMutation({ mutationFn: (_version: string | undefined) => serversApi.applyTemplate(configId, sid, { ...source(), dryRun: true }) });
  const run = useMutation({
    mutationFn: (skipBackup: boolean) => serversApi.applyTemplate(configId, sid, { ...request(), skipBackup }),
    onMutate: () => setConfirming(false),
    // Groups, channels, music bots, flows and settings are all new now.
    onSettled: () => queryClient.invalidateQueries(),
  });
  const startOver = () => { check.reset(); run.reset(); setChoices({ passwords: {}, open: {} }); };

  // It says nothing about a package that was changed since.
  const preview = run.isPending || check.variables === pack?.version ? check.data : undefined;
  const locked = preview?.outcomes.filter((o) => o.kind === 'channel' && preview.passwords.includes(o.oldId)) ?? [];
  const undecided = locked.filter((o) => !choices.open[keyOf(o)] && !choices.passwords[keyOf(o)]).length;
  const coming = preview?.outcomes.filter((o) => o.status === 'ready') ?? [];
  const work = coming.length + (preview?.changes.length ?? 0) + [...preview?.flows ?? [], ...preview?.musicBots ?? []].filter((f) => f.status === 'ready').length + locked.length;
  const busy = check.isPending || run.isPending;
  const failed = run.error ?? check.error;
  const code = (failed as any)?.response?.data?.code;
  const option = (key: keyof typeof options, label: string) => (
    <Option id={`template-use-${key}`} label={label} checked={options[key]} disabled={busy} onChange={(v) => { startOver(); setOptions({ ...options, [key]: v }); }} />
  );

  return (
    <>
      <Section title={t('pages.serverTemplates.apply.title')}>
        <p className="text-sm">{t('pages.serverTemplates.apply.target')} <span className="font-medium break-words">{target}</span></p>
        <p className="text-xs text-muted-foreground max-w-3xl">{t('pages.serverTemplates.apply.hint')}</p>
        <div className="flex flex-wrap items-start gap-2">
          <Select value={pack ? packageId : ''} disabled={busy || !packages?.length} onValueChange={(id) => { startOver(); setFile(null); setPackageId(id); }}>
            <SelectTrigger className="w-full sm:w-72" aria-label={t('pages.templates.packages.one')} data-testid="template-package"><SelectValue placeholder={t('pages.serverTemplates.apply.pickPackage')} /></SelectTrigger>
            <SelectContent>{packages?.map((p) => <SelectItem key={p.id} value={String(p.id)}>{p.name} v{p.version}</SelectItem>)}</SelectContent>
          </Select>
          <TemplateFileButton id="template" file={file} disabled={busy} onFile={(f) => { startOver(); setPackageId(''); setFile(f); }} />
        </div>
        {pack && !loaded.data && (loaded.error ? <LoadError error={loaded.error} /> : <p className="text-xs text-muted-foreground">{t('common.loading')}</p>)}
        {template?.server && option('server', t('pages.serverTemplates.apply.withServer'))}
        {!!template?.musicBots?.length && option('musicBots', t('pages.serverTemplates.apply.withMusicBots', { count: template.musicBots.length }))}
        {!!template?.flows?.length && option('flows', t('pages.serverTemplates.apply.withFlows', { count: template.flows.length }))}
        <Button onClick={() => { startOver(); check.mutate(pack?.version); }} disabled={!template || busy} data-testid="template-check">
          <SearchCheck className="h-4 w-4 mr-1" /> {t(check.isPending ? 'pages.serverMigration.checking' : 'pages.serverMigration.check')}
        </Button>
        <p className="text-xs text-muted-foreground">{t('pages.serverTemplates.apply.checkHint')}</p>
      </Section>

      {preview && !run.data && (
        <>
          <Section title={t('pages.serverMigration.create.title')}>
            {preview.check && <RightsView check={preview.check} notChecked={preview.changes.some((c) => c.item === 'field')} />}
            {KINDS.map((k) => <NameList key={k} kind={k} items={coming.filter((o) => o.kind === k)} all={preview.outcomes} />)}
            <Changes changes={preview.changes} />
            <Added kind="musicBots" items={preview.musicBots} />
            <Added kind="flows" items={preview.flows} />
            {preview.leftover.length > 0 && <p className="text-xs text-muted-foreground">{t('pages.serverTemplates.apply.leftover', { name: preview.leftover[0] })}</p>}
          </Section>
          {locked.length > 0 && <Passwords items={locked} all={preview.outcomes} choices={choices} onChange={(next) => { run.reset(); setChoices(next); }} disabled={busy} />}
        </>
      )}

      {failed && (
        <div className="space-y-2" role="alert" data-testid="template-error">
          <p className="text-sm text-destructive break-words">{errorReason(failed, t)}</p>
          {code === 'TARGET_NOT_EMPTY' && <Button variant="outline" size="sm" asChild><Link to="/server-migration">{t('pages.serverMigration.title')}</Link></Button>}
          {code === 'BACKUP_FAILED' && preview && <Button variant="outline" size="sm" onClick={() => run.mutate(true)}>{t('pages.serverTemplates.apply.withoutBackup')}</Button>}
        </div>
      )}

      {preview && !run.data && (
        <div className="space-y-1">
          <Button onClick={() => setConfirming(true)} disabled={busy || undecided > 0 || work === 0} data-testid="template-run">
            <ClipboardCheck className="h-4 w-4 mr-1" /> {t(run.isPending ? 'pages.serverTemplates.apply.running' : 'pages.serverTemplates.apply.run')}
          </Button>
          {undecided > 0 && <p className="text-xs text-muted-foreground">{t('pages.serverMigration.passwords.open', { count: undecided })}</p>}
          {work === 0 && <p className="text-xs text-muted-foreground">{t('pages.serverTemplates.apply.nothing')}</p>}
          {run.isPending && <p className="text-xs text-muted-foreground" role="status">{t('pages.serverMigration.runningHint')}</p>}
          <ConfirmDialog open={confirming} onOpenChange={setConfirming} onConfirm={() => run.mutate(false)}
            title={t('pages.serverTemplates.confirm.title', { target })} confirmLabel={t('pages.serverTemplates.apply.run')}
            description={t('pages.serverTemplates.confirm.description', { template: pack?.name ?? template?.name, target })} />
        </div>
      )}

      {run.data && <Result result={run.data} />}
    </>
  );
}

function Result({ result }: { result: ServerTemplateApplyResult }) {
  const { t } = useTranslation();
  // What was there already is among the changes, or was right as it was.
  const outcomes = result.outcomes.filter((o) => !['name-taken', 'already-restored'].includes(o.reason ?? ''));
  return (
    <Section title={t('pages.serverMigration.resultTitle')}>
      {result.stopped && <p className="text-sm text-destructive break-words" role="alert">{t('pages.serverTemplates.stopped', { reason: result.stopped })}</p>}
      <ResultView result={{ ...result, outcomes }} fromFile />
      <Changes changes={result.changes} done />
      <Added kind="musicBots" items={result.musicBots} />
      <Added kind="flows" items={result.flows} />
    </Section>
  );
}

/** Rights and settings of what is there already, one fold per group or channel; failed ones are open. */
function Changes({ changes, done = false }: { changes: ServerTemplateChange[]; done?: boolean }) {
  const { t } = useTranslation();
  if (changes.length === 0) return null;
  const keyOfChange = (c: ServerTemplateChange) => `${c.kind}:${c.id}:${c.name}`;
  const objects = [...new Set(changes.map(keyOfChange))].map((key) => [key, changes.filter((c) => keyOfChange(c) === key)] as const);
  return (
    <div className="space-y-1 text-sm" data-testid="template-changes">
      <h3 className="font-medium">{t(done ? 'pages.serverTemplates.changes.done' : 'pages.serverTemplates.changes.title')}</h3>
      {objects.map(([key, list]) => {
        const { kind, name } = list[0];
        const failed = list.filter((c) => c.status === 'failed').length;
        return (
          <details key={key} open={failed > 0}>
            <summary className="cursor-pointer break-words">
              {kind === 'server' ? t('pages.serverTemplates.changes.server') : <>{name} <span className="text-xs text-muted-foreground">{t(`pages.snapshotCompare.kinds.${kind}`)}</span></>}{' '}
              <span className="text-xs text-muted-foreground">({t('pages.serverTemplates.changes.count', { count: list.length })}{failed > 0 && <span className="text-destructive">, {t('pages.serverTemplates.changes.failed', { count: failed })}</span>})</span>
            </summary>
            <ul className="pl-5 mt-1 space-y-0.5 text-xs">
              {list.map((c) => (
                <li key={`${c.item}:${c.key}`} className="break-words">
                  <span className="line-clamp-3">
                    <span className={c.item === 'perm' ? 'font-mono break-all' : ''}>{c.item === 'perm' ? c.key : t(`pages.snapshotCompare.fields.${c.key}`, { defaultValue: c.key })}</span>
                    <span className="text-muted-foreground"> → {changeValue(t, c)}</span>
                  </span>
                  {c.message && <span className="block text-destructive">{c.message}</span>}
                </li>
              ))}
            </ul>
          </details>
        );
      })}
    </div>
  );
}

/** The music bots or flows of the template, each with what becomes of it. */
function Added({ kind, items }: { kind: 'musicBots' | 'flows'; items: Array<ServerTemplateMusicBotOutcome & Partial<Pick<ServerTemplateFlowOutcome, 'open'>>> }) {
  const { t } = useTranslation();
  if (items.length === 0) return null;
  const variant = { ready: 'success', created: 'success', skipped: 'warning', failed: 'destructive' } as const;
  return (
    <div className="space-y-1 text-sm" data-testid={kind === 'flows' ? 'template-flows' : 'template-music-bots'}>
      <h3 className="font-medium">{t(`pages.serverTemplates.${kind}.title`)}</h3>
      <p className="text-xs text-muted-foreground">{t(`pages.serverTemplates.${kind}.hint`)}</p>
      <ul className="space-y-1">
        {items.map((o, i) => (
          // Two may have the same name.
          <li key={`${i}:${o.name}`} className="break-words">
            <Badge variant={variant[o.status]}>{t(`pages.serverTemplates.flows.${o.status}`)}</Badge>{' '}
            {o.id ? <Link className="underline" to={kind === 'flows' ? `/bots/${o.id}` : '/music-bots'}>{o.name}</Link> : o.name}
            {o.status === 'failed' && <span className="block text-xs text-destructive">{o.message ?? t('pages.serverTemplates.flows.afterStop')}</span>}
            {!!o.open?.length && <span className="block text-xs text-muted-foreground">{t('pages.serverTemplates.flows.open')} {o.open.map((f) => `${f.node} (${f.field})`).join(', ')}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
