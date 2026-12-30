import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { Rocket, SearchCheck } from 'lucide-react';
import { isTypedName } from '@ts6/common';
import type { CleanupScope, PackageSource, ServerTemplateApplyRequest, ServerTemplateApplyResult, ServerTemplateMode } from '@ts6/common';
import { serversApi } from '@/api/servers.api';
import { useServerTargets } from '@/hooks/use-server-targets';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { ServerTargets } from '@/components/shared/ServerTargets';
import { withTicks } from '@/components/shared/TickGroup';
import { Passwords, Section, type PasswordChoices } from '@/components/snapshot/TransferParts';
import { CleanupScopes, FilesGone, ON_SERVER, TypeServerName } from '@/components/templates/CleanupParts';
import { DeployPreview, DeployResult, DeploySteps, workOf } from '@/components/templates/DeployReport';
import { Option } from '@/components/templates/TemplateParts';
import { Button } from '@/components/ui/button';
import { deployTo, errorCode, holdPage, isPackageChanged, runJobs, shownStatus, targetName, type DeployJob, type DeployStep } from '@/lib/deploy';
import type { FullLayout } from '@/lib/package-layout';
import { keyOf } from '@/lib/transfer-outcomes';

/** First part of the query key of what is deployed. */
export const COMPOSITION = 'template-composition';
export type DeployPhase = 'check' | 'run' | null;
/** What goes on the servers, as it was put together (`hash`) and arranged since. */
export interface DeployContent { source: PackageSource; hash: string; layout: FullLayout; nameProblem: boolean }
type Settings = Required<Pick<ServerTemplateApplyRequest, 'mode' | 'server' | 'musicBots' | 'flows'>>;

const MODES = ['full', 'add'] as const satisfies readonly ServerTemplateMode[];
const send: Parameters<typeof runJobs>[1] = (job, cleared) => deployTo(serversApi, job, cleared);

/** Where and how, then the check, the run and what became of it on each server. The results stay when the contents change. */
export function DeployRun({ content, phase, onPhase, onCheck, onChanged }: {
  content: DeployContent | null; phase: DeployPhase; onPhase: (phase: DeployPhase) => void; onCheck: () => void; onChanged: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const servers = useServerTargets();
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [chosen, setChosen] = useState<Omit<Settings, 'server'>>({ mode: 'full', musicBots: true, flows: true });
  /** The hash of the contents whose server settings are wanted: those of another package are not. */
  const [serverOf, setServerOf] = useState('');
  /** `of`: what was checked, or decided on; anything else since then makes it outdated. */
  const [check, setCheck] = useState<{ of: string; steps: DeployStep[] }>({ of: '', steps: [] });
  const [choices, setChoices] = useState<PasswordChoices & { of: string }>({ of: '', passwords: {}, open: {} });
  const [results, setResults] = useState<DeployStep[]>([]);
  const [confirming, setConfirming] = useState(false);
  /** What to clear on every server before; null: nothing. */
  const [clear, setClear] = useState<CleanupScope[] | null>(null);
  /** The names of the servers that are cleared, typed by hand, by target. */
  const [typed, setTyped] = useState<Record<string, string>>({});
  const busy = phase !== null;

  const settings: Settings = { ...chosen, server: serverOf !== '' && serverOf === content?.hash };
  const targets = servers.groups.flatMap((g) => g.servers).filter((s) => s.running && ticked.has(s.key));
  const base: ServerTemplateApplyRequest = { ...content?.source, hash: content?.hash, layout: content?.layout, ...settings };
  // Only as long as the contents are the same do the numbers in `passwords` mean the same channels.
  const contentKey = JSON.stringify([content?.source, content?.hash, content?.layout]);
  const scopes = clear?.length ? clear : undefined;
  const checkKey = JSON.stringify([base, scopes, targets.map((s) => s.key)]);
  const checked = content && check.of === checkKey ? check.steps : [];
  const outdated = check.of !== '' && check.of !== checkKey;

  const outcomes = [...new Map(checked.flatMap((s) => s.result?.outcomes ?? []).map((o) => [keyOf(o), o])).values()];
  const refs = new Set(checked.flatMap((s) => s.result?.passwords ?? []));
  const locked = outcomes.filter((o) => o.kind === 'channel' && refs.has(o.oldId));
  const undecided = locked.filter((o) => !choices.open[keyOf(o)] && !choices.passwords[keyOf(o)]).length;
  const channelsFor = ({ passwords }: ServerTemplateApplyResult) => locked.filter((o) => passwords.includes(o.oldId))
    .map((o) => (choices.open[keyOf(o)] ? { id: o.oldId, noPassword: true } : { id: o.oldId, password: choices.passwords[keyOf(o)] }));
  const ready = checked.filter((s) => s.result && workOf(s.result) > 0);
  const clearing = ready.filter((s) => s.cleared?.items.length);

  const finish = async (steps: DeployStep[]) => {
    if (steps.some((s) => isPackageChanged(s.error))) await onChanged();
    onPhase(null);
  };
  const runCheck = async () => {
    onPhase('check');
    onCheck();
    if (choices.of !== contentKey) setChoices({ of: contentKey, passwords: {}, open: {} });
    await finish(await runJobs(targets.map((target) => ({ target, request: { ...base, dryRun: true }, clear: scopes && { scopes, dryRun: true } })), send, (steps) => setCheck({ of: checkKey, steps })));
  };
  const deploy = async (jobs: DeployJob[], show: (steps: DeployStep[]) => void) => {
    setConfirming(false);
    onPhase('run');
    const steps = await holdPage(() => runJobs(jobs, send, show));
    // The servers are not as they were checked any more, and everything on them may be new.
    setCheck({ of: '', steps: [] });
    void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== COMPOSITION });
    await finish(steps);
  };
  const deployAll = () => deploy(ready.map(({ target, result, cleared }) => ({
    target, request: { ...base, channels: channelsFor(result!) },
    clear: scopes && cleared?.items.length ? { scopes, hash: cleared.hash, confirmName: typed[target.key] } : undefined,
  })), setResults);
  const withoutBackup = ({ target, request }: DeployStep) => deploy([{ target, request: { ...request, skipBackup: true } }],
    ([step]) => setResults((old) => old.map((s) => (s.target.key === target.key ? step : s))));

  return (
    <>
      {content && (
        <fieldset disabled={busy} className="min-w-0 space-y-5">
          <Section title={t('pages.templates.deploy.targets.title')}>
            <p className="text-xs text-muted-foreground">{t('pages.templates.deploy.targets.hint')}</p>
            <ServerTargets list={servers} ticked={ticked} onTick={(keys, on) => setTicked(withTicks(ticked, keys, on))} disabled={busy} testId="deploy-targets" />
          </Section>
          {targets.length > 0 && (
            <>
              <HowSection layout={content.layout} settings={settings} onChange={({ server, ...rest }) => { setChosen(rest); setServerOf(server ? content.hash : ''); }} clear={clear} onClear={setClear} disabled={busy} />
              <Section title={t('pages.templates.deploy.check.title')}>
                <p className="text-xs text-muted-foreground">{t('pages.serverTemplates.apply.checkHint')}</p>
                <Button onClick={() => void runCheck()} disabled={busy || content.nameProblem} data-testid="deploy-check">
                  <SearchCheck className="h-4 w-4 mr-1" /> {t(phase === 'check' ? 'pages.serverMigration.checking' : 'pages.serverMigration.check')}
                </Button>
                {content.nameProblem && <p className="text-xs text-destructive">{t('pages.templates.deploy.check.names')}</p>}
                {outdated && <p className="text-xs text-amber-800 dark:text-amber-500" role="status">{t('pages.templates.deploy.check.outdated')}</p>}
              </Section>
            </>
          )}
        </fieldset>
      )}

      {checked.length > 0 && phase !== 'run' && (
        <DeploySteps steps={checked} testId="deploy-check-result" failed={() => <p className="text-sm">{t('pages.templates.deploy.check.notDeployed')}</p>}>
          {(result, { request, target }) => <DeployPreview result={result} mode={request.mode} target={target} />}
        </DeploySteps>
      )}
      {locked.length > 0 && <Passwords items={locked} all={outcomes} choices={choices} onChange={setChoices} disabled={busy} />}
      {checked.length > 0 && (
        <Section title={t('pages.templates.deploy.run.title')}>
          <Button onClick={() => { setTyped({}); setConfirming(true); }} disabled={busy || undecided > 0 || ready.length === 0} data-testid="deploy-run">
            <Rocket className="h-4 w-4 mr-1" /> {t(phase === 'run' ? 'pages.templates.deploy.run.running' : 'pages.templates.deploy.run.button', { count: ready.length })}
          </Button>
          {undecided > 0 && <p className="text-xs text-muted-foreground">{t('pages.serverMigration.passwords.open', { count: undecided })}</p>}
          {!busy && ready.length === 0 && <p className="text-xs text-muted-foreground">{t('pages.templates.deploy.run.nothing')}</p>}
          <p className="text-xs text-muted-foreground">{t('pages.templates.deploy.run.hint')}{clearing.length > 0 && ` ${t('pages.templates.deploy.clear.keepOpen')}`}</p>
        </Section>
      )}
      {(busy || !outdated) && <Progress phase={phase} checked={phase === 'check' ? check.steps : checked} results={results} />}
      <ConfirmDialog open={confirming} onOpenChange={setConfirming} onConfirm={() => void deployAll()} confirmLabel={t(clearing.length ? 'pages.templates.deploy.clear.run' : 'pages.templates.deploy.run.confirm')}
        destructive={clearing.length > 0} confirmDisabled={!clearing.every((s) => isTypedName(typed[s.target.key] ?? '', s.cleared!.serverName))}
        title={t('pages.templates.deploy.run.confirmTitle', { count: ready.length })} description={t(clearing.length ? 'pages.templates.deploy.clear.confirm' : `pages.templates.deploy.run.${settings.mode}`)}>
        <div className="max-h-[45vh] space-y-2 overflow-y-auto p-1 text-sm" data-testid="deploy-confirm">
          <TargetNames steps={ready} />
          {clearing.length > 0 && (
            <>
              <FilesGone results={clearing.map((s) => s.cleared!)} />
              {settings.mode === 'full' && <p>{t('pages.templates.deploy.clear.full')}</p>}
            </>
          )}
          {clearing.map(({ target, cleared }) => (
            <TypeServerName key={target.key} id={`clear-${target.key}`} name={cleared!.serverName} connection={target.connection} value={typed[target.key] ?? ''} onChange={(v) => setTyped((old) => ({ ...old, [target.key]: v }))} />
          ))}
          {ready.length < checked.length && <><p>{t('pages.templates.deploy.run.leftOut')}</p><TargetNames steps={checked.filter((s) => !ready.includes(s))} /></>}
        </div>
      </ConfirmDialog>

      {results.length > 0 && (
        <>
          <h2 className="text-base font-semibold">{t('pages.serverMigration.resultTitle')}</h2>
          <DeploySteps steps={results} testId="deploy-result" failed={(step) => errorCode(step.error) === 'BACKUP_FAILED' && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void withoutBackup(step)}>{t('pages.templates.deploy.run.withoutBackup')}</Button>
          )}>
            {(result, { request, target }) => <DeployResult result={result} mode={request.mode} target={target} />}
          </DeploySteps>
        </>
      )}
    </>
  );
}

/** What happens to things of the same name, and which parts besides groups and channels come along. */
function HowSection({ layout, settings, onChange, clear, onClear, disabled }: {
  layout: FullLayout; settings: Settings; onChange: (settings: Settings) => void; clear: CleanupScope[] | null; onClear: (scopes: CleanupScope[] | null) => void; disabled: boolean;
}) {
  const { t } = useTranslation();
  const option = (key: 'server' | 'musicBots' | 'flows', label: string) => (
    <Option id={`deploy-use-${key}`} label={label} checked={settings[key]} disabled={disabled} onChange={(v) => onChange({ ...settings, [key]: v })} />
  );
  return (
    <Section title={t('pages.templates.deploy.mode.title')}>
      <fieldset className="min-w-0 space-y-2" aria-label={t('pages.templates.deploy.mode.title')} data-testid="deploy-mode">
        {MODES.map((mode) => (
          <label key={mode} className="flex items-start gap-2 text-sm">
            <input type="radio" name="deploy-mode" className="mt-1" checked={settings.mode === mode} onChange={() => onChange({ ...settings, mode })} />
            <span className="min-w-0">{t(`pages.templates.deploy.mode.${mode}`)}<span className="block text-xs text-muted-foreground">{t(`pages.templates.deploy.mode.${mode}Hint`)}</span></span>
          </label>
        ))}
      </fieldset>
      <p className="text-xs text-muted-foreground">{t('pages.templates.deploy.mode.always')}</p>
      {layout.server && option('server', t('pages.serverTemplates.apply.withServer'))}
      {layout.musicBots.length > 0 && option('musicBots', t('pages.serverTemplates.apply.withMusicBots', { count: layout.musicBots.length }))}
      {layout.flows.length > 0 && option('flows', t('pages.serverTemplates.apply.withFlows', { count: layout.flows.length }))}
      <Option id="deploy-clear" label={t('pages.templates.deploy.clear.title')} checked={clear !== null} disabled={disabled} onChange={(v) => onClear(v ? ON_SERVER : null)} />
      {clear && (
        <div className="ml-6 space-y-2">
          <p className="text-xs text-muted-foreground">{t('pages.templates.deploy.clear.hint')}</p>
          <CleanupScopes id="deploy-clear" scopes={clear} onChange={onClear} disabled={disabled} />
        </div>
      )}
    </Section>
  );
}

/** Says also when it is over: a screen reader is told nothing of the results themselves. */
function Progress({ phase, checked, results }: { phase: DeployPhase; checked: DeployStep[]; results: DeployStep[] }) {
  const { t } = useTranslation();
  const isCheck = phase === 'check' || (phase === null && checked.length > 0);
  const steps = isCheck ? checked : results;
  const at = steps.findIndex((s) => s.status === 'running');
  const count = (status: string) => steps.filter((s) => shownStatus(s) === status).length;
  const over = () => (isCheck ? t('pages.templates.deploy.check.over') : t('pages.templates.deploy.run.over', { done: count('done'), partly: count('partly'), failed: count('failed') }));
  return (
    <p className="text-sm empty:hidden" role="status">
      {at >= 0 ? t('pages.templates.deploy.progress', { at: at + 1, total: steps.length, name: targetName(steps[at].target) }) : phase === null && steps.length > 0 && over()}
    </p>
  );
}

function TargetNames({ steps }: { steps: DeployStep[] }) {
  return <ul className="list-disc pl-5">{steps.map(({ target }) => <li key={target.key} className="break-words">{targetName(target)}</li>)}</ul>;
}
