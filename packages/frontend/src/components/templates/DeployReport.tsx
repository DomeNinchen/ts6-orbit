// What a deploy shows for each virtual server: what the check found, and what became of it.
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ServerTemplateApplyResult, ServerTemplateChange, ServerTemplateFlowOutcome, ServerTemplateMode, ServerTemplateMusicBotOutcome, SnapshotRestoreOutcome } from '@ts6/common';
import { Badge } from '@/components/ui/badge';
import { changeValue } from '@/components/snapshot/ResetDialog';
import { ResultView } from '@/components/snapshot/RestoreGroupsDialog';
import { NameList, RightsView, Section } from '@/components/snapshot/TransferParts';
import { BackupLine, CleanupList, ServerLink } from '@/components/templates/CleanupParts';
import { isEmptied, isPackageChanged, isRefused, shownStatus, targetName, type DeployStep } from '@/lib/deploy';
import type { ServerTarget } from '@/hooks/use-server-targets';
import { pathOf } from '@/lib/transfer-outcomes';
import { errorReason } from '@/lib/ts-errors';

const KINDS = ['serverGroup', 'channelGroup', 'channel'] as const;
const BADGE = { waiting: 'secondary', running: 'default', done: 'success', partly: 'warning', failed: 'destructive' } as const;

/** It has the name of something on the server, which is taken for the same. */
const isThere = (o: SnapshotRestoreOutcome) => ['name-taken', 'already-restored'].includes(o.reason ?? o.status);
const isReady = (o: { status: string }) => o.status === 'ready';

/** How much a run would do. */
export const workOf = (r: ServerTemplateApplyResult) => [...r.outcomes, ...r.flows, ...r.musicBots].filter(isReady).length + r.changes.length + r.passwords.length;


/** One card for each virtual server. `children`: what there is to say about its result; `failed`: more about its error. */
export function DeploySteps({ steps, testId, children, failed }: {
  steps: DeployStep[]; testId: string; children: (result: ServerTemplateApplyResult, step: DeployStep) => ReactNode; failed: (step: DeployStep) => ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-3" data-testid={testId}>
      {steps.map((step) => {
        const { target, status, cleared, result, error } = step;
        const shown = shownStatus(step);
        return (
          <Section key={target.key} title={targetName(target)}>
            <Badge variant={BADGE[shown]}>{t(`pages.templates.deploy.status.${shown}`)}</Badge>
            {cleared && (
              <div className="space-y-2" data-testid="deploy-cleared">
                <h3 className="text-sm font-medium">{t(cleared.dryRun ? 'pages.templates.deploy.clear.would' : 'pages.templates.deploy.clear.cleared')}</h3>
                <CleanupList result={cleared} />
                {cleared.stopped && <p className="text-sm text-destructive break-words" role="alert">{t('pages.templates.cleanup.run.stopped', { reason: cleared.stopped })}</p>}
                {cleared.backup && <BackupLine name={cleared.backup} target={target} />}
              </div>
            )}
            {result && children(result, step)}
            {status === 'failed' && (
              <div className="space-y-2" role="alert">
                <p className="text-sm text-destructive break-words">{isEmptied(step) && isPackageChanged(error) ? t('pages.templates.deploy.clear.changed') : errorReason(error, t)}</p>
                {isEmptied(step) && <p className="text-sm font-medium">{t(isRefused(error) ? 'pages.templates.deploy.clear.emptied' : 'pages.templates.deploy.clear.unknown')}</p>}
                {failed(step)}
              </div>
            )}
          </Section>
        );
      })}
    </div>
  );
}

export function DeployPreview({ result, mode, target }: { result: ServerTemplateApplyResult; mode?: ServerTemplateMode; target: ServerTarget }) {
  const { t } = useTranslation();
  const { outcomes, changes, check } = result;
  const coming = outcomes.filter(isReady);
  const there = outcomes.filter(isThere);
  const leftOut = outcomes.filter((o) => o.status === 'skipped' && !isThere(o));
  const nothing = workOf(result) === 0;
  return (
    <>
      {nothing && <p className="text-sm">{t('pages.templates.deploy.check.nothing')}</p>}
      {check && !nothing && <RightsView check={check} notChecked={changes.some((c) => c.item === 'field')} />}
      {KINDS.map((k) => <NameList key={k} kind={k} items={coming.filter((o) => o.kind === k)} all={outcomes} />)}
      <Changes changes={changes} />
      {mode === 'add' && <Fold title={t('pages.serverMigration.create.there', { count: there.length })} names={there.map((o) => pathOf(outcomes, o))} />}
      <Fold title={t('pages.serverMigration.create.skipped', { count: leftOut.length })}
        names={leftOut.map((o) => [pathOf(outcomes, o), t(`pages.snapshotCompare.restore.status.skipped-${o.reason}`)].join(': '))} />
      <Added kind="musicBots" target={target} items={result.musicBots} />
      <Added kind="flows" target={target} items={result.flows} />
    </>
  );
}

export function DeployResult({ result, mode, target }: { result: ServerTemplateApplyResult; mode?: ServerTemplateMode; target: ServerTarget }) {
  const { t } = useTranslation();
  // In the mode "full" what was there already is among the changes, or was right as it was.
  const outcomes = mode === 'add' ? result.outcomes : result.outcomes.filter((o) => !isThere(o));
  return (
    <>
      {result.stopped && <p className="text-sm text-destructive break-words" role="alert">{t('pages.serverTemplates.stopped', { reason: result.stopped })}</p>}
      <ResultView result={{ ...result, outcomes }} fromFile />
      <Changes changes={result.changes} done />
      <Added kind="musicBots" target={target} items={result.musicBots} />
      <Added kind="flows" target={target} items={result.flows} />
    </>
  );
}

function Fold({ title, names }: { title: string; names: string[] }) {
  if (names.length === 0) return null;
  return (
    <details>
      <summary className="cursor-pointer text-sm">{title}</summary>
      <ul className="list-disc pl-5 mt-1 text-xs text-muted-foreground">
        {names.map((name, i) => <li key={`${i}:${name}`} className="break-words">{name}</li>)}
      </ul>
    </details>
  );
}

/** Rights and settings of what is there already, one fold per group or channel; failed ones are open. */
function Changes({ changes, done = false }: { changes: ServerTemplateChange[]; done?: boolean }) {
  const { t } = useTranslation();
  if (changes.length === 0) return null;
  const keyOfChange = (c: ServerTemplateChange) => `${c.kind}:${c.id}:${c.name}`;
  const objects = [...new Set(changes.map(keyOfChange))].map((key) => [key, changes.filter((c) => keyOfChange(c) === key)] as const);
  return (
    <div className="space-y-1 text-sm" data-testid="deploy-changes">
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
function Added({ kind, target, items }: { kind: 'musicBots' | 'flows'; target: ServerTarget; items: Array<ServerTemplateMusicBotOutcome & Partial<Pick<ServerTemplateFlowOutcome, 'open'>>> }) {
  const { t } = useTranslation();
  if (items.length === 0) return null;
  const variant = { ready: 'success', created: 'success', skipped: 'warning', failed: 'destructive' } as const;
  return (
    <div className="space-y-1 text-sm" data-testid={kind === 'flows' ? 'deploy-flows' : 'deploy-music-bots'}>
      <h3 className="font-medium">{t(`pages.serverTemplates.${kind}.title`)}</h3>
      <p className="text-xs text-muted-foreground">{t(`pages.serverTemplates.${kind}.hint`)}</p>
      <ul className="space-y-1">
        {items.map((o, i) => (
          // Two may have the same name.
          <li key={`${i}:${o.name}`} className="break-words">
            <Badge variant={variant[o.status]}>{t(`pages.serverTemplates.flows.${o.status}`)}</Badge>{' '}
            {o.id ? <ServerLink target={target} to={kind === 'flows' ? `/bots/${o.id}` : '/music-bots'}>{o.name}</ServerLink> : o.name}
            {o.status === 'failed' && <span className="block text-xs text-destructive">{o.message ?? t('pages.serverTemplates.flows.afterStop')}</span>}
            {!!o.open?.length && <span className="block text-xs text-muted-foreground">{t('pages.serverTemplates.flows.open')} {o.open.map((f) => `${f.node} (${f.field})`).join(', ')}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
