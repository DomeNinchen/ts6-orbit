import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ListChecks, Trash2 } from 'lucide-react';
import { isTypedName, type CleanupScope, type ServerCleanupResult } from '@ts6/common';
import { serversApi } from '@/api/servers.api';
import { useServerTargets, type ServerTarget } from '@/hooks/use-server-targets';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { Section } from '@/components/snapshot/TransferParts';
import { BackupLine, CleanupList, CleanupScopes, FilesGone, TypeServerName } from '@/components/templates/CleanupParts';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select';
import { holdPage, targetName } from '@/lib/deploy';
import { errorReason } from '@/lib/ts-errors';

/** Clears a virtual server (#714): it is chosen here, not taken from the selector at the top, and nothing goes that was not listed. */
export function CleanupTab() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const servers = useServerTargets();
  const [key, setKey] = useState('');
  const [scopes, setScopes] = useState<CleanupScope[]>([]);
  /** `of`: what was asked for; anything else chosen since makes the list outdated. */
  const [listed, setListed] = useState<{ of: string; plan: ServerCleanupResult } | null>(null);
  const [done, setDone] = useState<{ target: ServerTarget; result: ServerCleanupResult } | null>(null);
  const [typed, setTyped] = useState<string | null>(null);

  const target = servers.groups.flatMap((g) => g.servers).find((s) => s.running && s.key === key);
  const question = JSON.stringify([key, scopes]);
  const plan = listed?.of === question ? listed.plan : null;

  const list = useMutation({
    mutationFn: (at: ServerTarget) => serversApi.cleanup(at.configId, at.sid, { scopes, dryRun: true }),
    onMutate: () => { setListed(null); setDone(null); run.reset(); },
    onSuccess: (result) => setListed({ of: question, plan: result }),
  });
  const run = useMutation({
    mutationFn: ({ at, hash, confirmName }: { at: ServerTarget; hash: string; confirmName: string }) => holdPage(() => serversApi.cleanup(at.configId, at.sid, { scopes, hash, confirmName })),
    onSuccess: (result, { at }) => setDone({ target: at, result }),
    onSettled: () => {
      setTyped(null);
      setListed(null); // the server is not as it was listed any more
      void qc.invalidateQueries();
    },
  });
  const busy = list.isPending || run.isPending;

  // The button that had the focus is gone with the list.
  const outcome = useRef<HTMLDivElement>(null);
  const over = run.isSuccess || run.isError;
  useEffect(() => { if (over) outcome.current?.focus(); }, [over]);
  const progress = () => {
    if (list.isPending) return t('pages.templates.cleanup.list.loading');
    if (run.isPending) return t('pages.templates.cleanup.run.running');
    if (plan) return t('pages.templates.cleanup.list.ready', { count: plan.items.length });
    if (!done) return null;
    const count = done.result.items.filter((i) => i.status === 'done').length;
    return t('pages.templates.cleanup.run.over', { done: count, left: done.result.items.length - count });
  };

  return (
    <div className="space-y-5">
      <Section title={t('pages.templates.cleanup.where.title')}>
        <p className="text-xs text-muted-foreground">{t('pages.templates.cleanup.where.hint')}</p>
        {servers.error && <LoadError error={servers.error} />}
        {servers.groups.filter((g) => g.error).map((g) => <LoadError key={g.id} error={g.error} />)}
        <div className="space-y-1">
          <Label htmlFor="cleanup-server" className="text-xs">{t('pages.templates.cleanup.where.label')}</Label>
          <Select value={key} onValueChange={setKey} disabled={busy}>
            <SelectTrigger id="cleanup-server" className="w-full sm:w-96" data-testid="cleanup-server"><SelectValue placeholder={t('pages.templates.cleanup.where.pick')} /></SelectTrigger>
            <SelectContent>
              {servers.groups.filter((g) => g.servers.length > 0).map((g) => (
                <SelectGroup key={g.id}>
                  <SelectLabel>{g.name}</SelectLabel>
                  {g.servers.map((s) => <SelectItem key={s.key} value={s.key} disabled={!s.running}>{s.name}{!s.running && ` (${t('pages.misc.messageStopped')})`}</SelectItem>)}
                </SelectGroup>
              ))}
            </SelectContent>
          </Select>
        </div>
      </Section>
      <Section title={t('pages.templates.cleanup.what.title')}>
        <CleanupScopes id="cleanup" scopes={scopes} onChange={setScopes} disabled={busy} />
        <p className="text-xs text-muted-foreground">{t('pages.templates.cleanup.what.hint')}</p>
        <Button variant="outline" onClick={() => list.mutate(target!)} disabled={busy || !target || scopes.length === 0} data-testid="cleanup-check">
          <ListChecks className="h-4 w-4 mr-1" /> {t(list.isPending ? 'pages.templates.cleanup.list.loading' : 'pages.templates.cleanup.list.button')}
        </Button>
        {list.isError && <p className="text-sm text-destructive break-words" role="alert">{errorReason(list.error, t)}</p>}
        {listed && !plan && <p className="text-xs text-amber-800 dark:text-amber-500" role="status">{t('pages.templates.cleanup.list.outdated')}</p>}
      </Section>

      <p className="text-sm empty:hidden" role="status">{progress()}</p>
      {plan && target && (
        <Section title={t('pages.templates.cleanup.list.title', { name: targetName(target) })}>
          <CleanupList result={plan} />
          {plan.items.length > 0 && (
            <Button variant="destructive" onClick={() => setTyped('')} disabled={busy} data-testid="cleanup-run">
              <Trash2 className="h-4 w-4 mr-1" /> {t(run.isPending ? 'pages.templates.cleanup.run.running' : 'pages.templates.cleanup.run.button')}
            </Button>
          )}
        </Section>
      )}
      <div ref={outcome} tabIndex={-1} className="outline-none empty:hidden" data-testid="cleanup-result">
        {run.isError && <p className="text-sm text-destructive break-words" role="alert">{errorReason(run.error, t)}</p>}
        {done && (
          <Section title={t('pages.templates.cleanup.run.result', { name: targetName(done.target) })}>
            {done.result.stopped && <p className="text-sm text-destructive break-words" role="alert">{t('pages.templates.cleanup.run.stopped', { reason: done.result.stopped })}</p>}
            <CleanupList result={done.result} />
            {done.result.backup && <BackupLine name={done.result.backup} target={done.target} />}
          </Section>
        )}
      </div>

      {plan && target && (
        <ConfirmDialog open={typed !== null} onOpenChange={(open) => !open && !run.isPending && setTyped(null)} destructive title={t('pages.templates.cleanup.confirm.title', { name: plan.serverName })}
          description={t('pages.templates.cleanup.confirm.description', { count: plan.items.length })} confirmLabel={t('pages.templates.cleanup.run.button')}
          confirmDisabled={!isTypedName(typed ?? '', plan.serverName)} loading={run.isPending} onConfirm={() => run.mutate({ at: target, hash: plan.hash, confirmName: typed! })}>
          <FilesGone results={[plan]} />
          <TypeServerName id="cleanup-confirm" name={plan.serverName} value={typed ?? ''} onChange={setTyped} disabled={run.isPending} />
        </ConfirmDialog>
      )}
    </div>
  );
}
