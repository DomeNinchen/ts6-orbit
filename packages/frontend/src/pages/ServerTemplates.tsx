import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { SERVER_TEMPLATE_FORMAT } from '@ts6/common';
import type { ServerTemplateApplyRequest, ServerTemplateApplyResult, ServerTemplateChange, ServerTemplateExport, ServerTemplateFile, ServerTemplateFlowOutcome } from '@ts6/common';
import { ArrowLeft, ClipboardCheck, Download, LayoutTemplate, SearchCheck } from 'lucide-react';
import { serversApi } from '@/api/servers.api';
import { useServerStore } from '@/stores/server.store';
import { useServers, useVirtualServers } from '@/hooks/use-servers';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { EmptyState } from '@/components/shared/EmptyState';
import { changeValue } from '@/components/snapshot/ResetDialog';
import { ResultView } from '@/components/snapshot/RestoreGroupsDialog';
import { JsonFileButton, serverLabel } from '@/components/snapshot/SnapshotSource';
import { NameList, Passwords, RightsView, Section, type PasswordChoices } from '@/components/snapshot/TransferParts';
import { keyOf } from '@/lib/transfer-outcomes';
import { errorReason } from '@/lib/ts-errors';

const KINDS = ['serverGroup', 'channelGroup', 'channel'] as const;

/** Another virtual server in the selector starts over. */
export default function ServerTemplates() {
  const { selectedConfigId, selectedSid } = useServerStore();
  const { t } = useTranslation();
  if (!selectedConfigId || !selectedSid) return <EmptyState icon={LayoutTemplate} title={t('pages.noServerSelected')} description={t('pages.serverStats.selectServerFirst')} />;
  return (
    <div className="space-y-5" key={`${selectedConfigId}:${selectedSid}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" asChild>
          <Link to="/miscellaneous"><ArrowLeft className="h-4 w-4 mr-1" /> {t('nav.items.miscellaneous')}</Link>
        </Button>
        <h1 className="text-xl font-semibold">{t('pages.serverTemplates.title')}</h1>
      </div>
      <p className="text-sm text-muted-foreground max-w-3xl">{t('pages.serverTemplates.description')}</p>
      <CreateTemplate configId={selectedConfigId} sid={Number(selectedSid)} />
      <ApplyTemplate configId={selectedConfigId} sid={Number(selectedSid)} />
    </div>
  );
}

function useTargetLabel(configId: number, sid: number) {
  const { data: servers } = useServers();
  const { data: virtualServers } = useVirtualServers();
  return serverLabel(servers, virtualServers, configId, sid);
}

function Option({ id, label, checked, onChange, disabled }: { id: string; label: string; checked: boolean; onChange: (v: boolean) => void; disabled: boolean }) {
  return (
    <span className="flex items-center gap-2">
      <Checkbox id={id} checked={checked} disabled={disabled} onCheckedChange={(v) => onChange(v === true)} />
      <Label htmlFor={id} className="font-normal">{label}</Label>
    </span>
  );
}

function CreateTemplate({ configId, sid }: { configId: number; sid: number }) {
  const { t } = useTranslation();
  const label = useTargetLabel(configId, sid);
  const [withServer, setWithServer] = useState(false);
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: () => serversApi.exportTemplate(configId, sid, withServer),
    onSuccess: (r) => setName(r.template.name),
  });
  const download = () => {
    const template: ServerTemplateFile = { ...create.data!.template, name: name.trim() };
    const url = URL.createObjectURL(new Blob([JSON.stringify(template, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${template.name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'server'}.ts6template.json`;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <Section title={t('pages.serverTemplates.create.title')}>
      <p className="text-sm">{t('pages.serverTemplates.create.from')} <span className="font-medium break-words">{label}</span></p>
      <Option id="template-server" label={t('pages.serverTemplates.create.withServer')} checked={withServer} disabled={create.isPending} onChange={(v) => { setWithServer(v); create.reset(); }} />
      <Button onClick={() => create.mutate()} disabled={create.isPending} data-testid="template-create">
        <LayoutTemplate className="h-4 w-4 mr-1" /> {t(create.isPending ? 'pages.serverTemplates.create.running' : 'pages.serverTemplates.create.run')}
      </Button>
      {create.isError && <p className="text-sm text-destructive" role="alert">{errorReason(create.error, t)}</p>}
      {create.data && (
        <div className="space-y-3" data-testid="template-created">
          <Contents template={create.data.template} />
          <LeftOut leftOut={create.data.leftOut} />
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1 w-full sm:w-72">
              <Label htmlFor="template-name">{t('pages.serverTemplates.create.name')}</Label>
              <Input id="template-name" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
            </div>
            <Button variant="outline" onClick={download} disabled={!name.trim()} data-testid="template-download"><Download className="h-4 w-4 mr-1" /> {t('pages.serverTemplates.create.download')}</Button>
          </div>
        </div>
      )}
    </Section>
  );
}

function Contents({ template }: { template: ServerTemplateFile }) {
  const { t } = useTranslation();
  const parts = [
    t('pages.serverTemplates.contents.serverGroups', { count: template.serverGroups.length }), t('pages.serverTemplates.contents.channelGroups', { count: template.channelGroups.length }),
    t('pages.serverTemplates.contents.channels', { count: template.channels.length }), t('pages.serverTemplates.contents.flows', { count: template.flows?.length ?? 0 }),
    ...(template.server ? [t('pages.serverTemplates.contents.server')] : []),
  ];
  return <p className="text-sm">{t('pages.serverTemplates.contents.title')} {parts.join(', ')}</p>;
}

function LeftOut({ leftOut }: { leftOut: ServerTemplateExport['leftOut'] }) {
  const { t } = useTranslation();
  const { flows, ...counts } = leftOut;
  return (
    <div className="space-y-1 text-sm">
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

function ApplyTemplate({ configId, sid }: { configId: number; sid: number }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const target = useTargetLabel(configId, sid);
  const [file, setFile] = useState<{ name: string; template: ServerTemplateFile } | null>(null);
  const [fileError, setFileError] = useState(false);
  const [options, setOptions] = useState({ server: false, flows: true });
  const [choices, setChoices] = useState<PasswordChoices>({ passwords: {}, open: {} });
  const [confirming, setConfirming] = useState(false);

  const request = (): ServerTemplateApplyRequest => ({
    template: file!.template, ...options,
    channels: locked.filter((o) => choices.open[keyOf(o)] || choices.passwords[keyOf(o)]).map((o) => (choices.open[keyOf(o)] ? { id: o.oldId, noPassword: true } : { id: o.oldId, password: choices.passwords[keyOf(o)] })),
  });
  const check = useMutation({ mutationFn: () => serversApi.applyTemplate(configId, sid, { template: file!.template, ...options, dryRun: true }) });
  const run = useMutation({
    mutationFn: (skipBackup: boolean) => serversApi.applyTemplate(configId, sid, { ...request(), skipBackup }),
    onMutate: () => setConfirming(false),
    // Groups, channels, flows and settings are all new now.
    onSettled: () => queryClient.invalidateQueries(),
  });
  const startOver = () => { check.reset(); run.reset(); setChoices({ passwords: {}, open: {} }); };

  const preview = check.data;
  const locked = preview?.outcomes.filter((o) => o.kind === 'channel' && preview.passwords.includes(o.oldId)) ?? [];
  const undecided = locked.filter((o) => !choices.open[keyOf(o)] && !choices.passwords[keyOf(o)]).length;
  const coming = preview?.outcomes.filter((o) => o.status === 'ready') ?? [];
  const work = coming.length + (preview?.changes.length ?? 0) + (preview?.flows.filter((f) => f.status === 'ready').length ?? 0) + locked.length;
  const busy = check.isPending || run.isPending;
  const failed = run.error ?? check.error;
  const code = (failed as any)?.response?.data?.code;

  return (
    <>
      <Section title={t('pages.serverTemplates.apply.title')}>
        <p className="text-sm">{t('pages.serverTemplates.apply.target')} <span className="font-medium break-words">{target}</span></p>
        <p className="text-xs text-muted-foreground max-w-3xl">{t('pages.serverTemplates.apply.hint')}</p>
        <JsonFileButton id="template" label={file?.name ?? t('pages.serverTemplates.apply.pickFile')} disabled={busy} onFile={(name, json) => {
          const template = json?.format === SERVER_TEMPLATE_FORMAT ? json as ServerTemplateFile : null;
          startOver();
          setFile(template && { name, template });
          setFileError(!template);
        }} />
        {fileError && <p className="text-xs text-destructive" role="alert">{t('pages.serverTemplates.apply.notTemplate')}</p>}
        {file?.template.server && <Option id="template-use-server" label={t('pages.serverTemplates.apply.withServer')} checked={options.server} disabled={busy} onChange={(server) => { startOver(); setOptions({ ...options, server }); }} />}
        {!!file?.template.flows?.length && <Option id="template-use-flows" label={t('pages.serverTemplates.apply.withFlows', { count: file.template.flows.length })} checked={options.flows} disabled={busy} onChange={(flows) => { startOver(); setOptions({ ...options, flows }); }} />}
        <Button onClick={() => { startOver(); check.mutate(); }} disabled={!file || busy} data-testid="template-check">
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
            <Flows flows={preview.flows} />
            {preview.leftover.length > 0 && <p className="text-xs text-muted-foreground">{t('pages.serverTemplates.apply.leftover', { name: preview.leftover[0] })}</p>}
          </Section>
          {locked.length > 0 && <Passwords items={locked} all={preview.outcomes} choices={choices} onChange={(next) => { run.reset(); setChoices(next); }} disabled={busy} />}
        </>
      )}

      {failed && (
        <div className="space-y-2" role="alert" data-testid="template-error">
          <p className="text-sm text-destructive break-words">{errorReason(failed, t)}</p>
          {code === 'TARGET_NOT_EMPTY' && <Button variant="outline" size="sm" asChild><Link to="/server-migration">{t('pages.serverMigration.title')}</Link></Button>}
          {code === 'BACKUP_FAILED' && <Button variant="outline" size="sm" onClick={() => run.mutate(true)}>{t('pages.serverTemplates.apply.withoutBackup')}</Button>}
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
            description={t('pages.serverTemplates.confirm.description', { template: file!.template.name, target })} />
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
      <Flows flows={result.flows} />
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

function Flows({ flows }: { flows: ServerTemplateFlowOutcome[] }) {
  const { t } = useTranslation();
  if (flows.length === 0) return null;
  const variant = { ready: 'success', created: 'success', skipped: 'warning', failed: 'destructive' } as const;
  return (
    <div className="space-y-1 text-sm" data-testid="template-flows">
      <h3 className="font-medium">{t('pages.serverTemplates.flows.title')}</h3>
      <p className="text-xs text-muted-foreground">{t('pages.serverTemplates.flows.hint')}</p>
      <ul className="space-y-1">
        {flows.map((f, i) => (
          // Two flows may have the same name.
          <li key={`${i}:${f.name}`} className="break-words">
            <Badge variant={variant[f.status]}>{t(`pages.serverTemplates.flows.${f.status}`)}</Badge>{' '}
            {f.id ? <Link className="underline" to={`/bots/${f.id}`}>{f.name}</Link> : f.name}
            {f.status === 'failed' && <span className="block text-xs text-destructive">{f.message ?? t('pages.serverTemplates.flows.afterStop')}</span>}
            {f.open.length > 0 && <span className="block text-xs text-muted-foreground">{t('pages.serverTemplates.flows.open')} {f.open.map((o) => `${o.node} (${o.field})`).join(', ')}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
