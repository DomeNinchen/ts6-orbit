// What the clean-up tab and a deploy that clears the server first both show.
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { CLEANUP_SCOPES } from '@ts6/common';
import type { CleanupScope, ServerCleanupItem, ServerCleanupResult } from '@ts6/common';
import { placeLabel } from '@/components/snapshot/SwitchReferences';
import { Option } from '@/components/templates/TemplateParts';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { ServerTarget } from '@/hooks/use-server-targets';
import { useServerStore } from '@/stores/server.store';

/** Everything on the TeamSpeak server; music bots belong to the manager and have a tick of their own. */
export const ON_SERVER = CLEANUP_SCOPES.filter((s) => s !== 'musicBots');
const GROUPS = [['channel', 'delete'], ['serverGroup', 'delete'], ['channelGroup', 'delete'], ['channel', 'clear'], ['serverGroup', 'clear'], ['channelGroup', 'clear'], ['musicBot', 'delete']] as const;

export function CleanupScopes({ id, scopes, onChange, disabled }: { id: string; scopes: CleanupScope[]; onChange: (scopes: CleanupScope[]) => void; disabled: boolean }) {
  const { t } = useTranslation();
  // In one order, so that ticking the same again is the same question.
  const set = (list: readonly CleanupScope[], on: boolean) => onChange(CLEANUP_SCOPES.filter((s) => (list.includes(s) ? on : scopes.includes(s))));
  return (
    <fieldset className="min-w-0 space-y-2" disabled={disabled} aria-label={t('pages.templates.cleanup.what.title')} data-testid={`${id}-scopes`}>
      <Option id={`${id}-all`} label={t('pages.templates.cleanup.what.all')} checked={ON_SERVER.every((s) => scopes.includes(s))} disabled={disabled} onChange={(v) => set(ON_SERVER, v)} />
      <div className="ml-6 space-y-2">
        {ON_SERVER.map((s) => <Option key={s} id={`${id}-${s}`} label={t(`pages.templates.cleanup.what.${s}`)} checked={scopes.includes(s)} disabled={disabled} onChange={(v) => set([s], v)} />)}
      </div>
      <Option id={`${id}-musicBots`} label={t('pages.templates.cleanup.what.musicBots')} checked={scopes.includes('musicBots')} disabled={disabled} onChange={(v) => set(['musicBots'], v)} />
    </fieldset>
  );
}

/** Out of a result to a page that shows the virtual server in the selector at the top, which need not be the one the result is about. */
export function ServerLink({ target, to, children }: { target: Pick<ServerTarget, 'configId' | 'sid'>; to: string; children: ReactNode }) {
  const setServer = useServerStore((s) => s.setServer);
  return <Link className="underline" to={to} onClick={() => setServer(target.configId, target.sid)}>{children}</Link>;
}

export function BackupLine({ name, target }: { name: string; target: ServerTarget }) {
  const { t } = useTranslation();
  return <p className="text-xs text-muted-foreground break-words">{t('pages.templates.cleanup.run.backup', { name })} <ServerLink target={target} to={`/snapshot-compare?backup=${encodeURIComponent(`before-bulk/${name}`)}`}>{t('pages.snapshotCompare.title')}</ServerLink></p>;
}

/** What would go (a preview), or what became of it. */
export function CleanupList({ result }: { result: ServerCleanupResult }) {
  const { dryRun, items, kept, references, loginsUnknown } = result;
  const { t } = useTranslation();
  const channels = new Map(items.filter((i) => i.kind === 'channel').map((c) => [c.id, c]));
  const pathOf = (i: ServerCleanupItem): string => { const above = i.kind === 'channel' ? channels.get(i.parent ?? 0) : undefined; return above ? `${pathOf(above)} / ${i.name}` : i.name; };
  const people = items.reduce((n, i) => n + (i.clients ?? 0), 0);
  const mode = dryRun ? 'planned' : 'done';
  return (
    <div className="space-y-2 text-sm" data-testid="cleanup-list">
      {items.length === 0 && <p>{t('pages.templates.cleanup.list.nothing')}</p>}
      {GROUPS.map(([kind, action]) => {
        const group = items.filter((i) => i.kind === kind && i.action === action);
        const shown = dryRun ? group : group.filter((i) => i.status === 'done');
        if (shown.length === 0) return null;
        return (
          <details key={`${kind}:${action}`} open={dryRun}>
            <summary className="cursor-pointer font-medium">{t(`pages.templates.cleanup.list.${mode}.${action}.${kind}`, { count: shown.length })}</summary>
            <ul className="mt-1 max-h-60 list-disc overflow-y-auto pl-5 text-xs text-muted-foreground">
              {shown.map((i) => (
                <li key={i.id} className="break-words">{pathOf(i)}{i.permissions !== undefined && ` (${t('pages.templates.cleanup.list.permissions', { count: i.permissions })})`}</li>
              ))}
            </ul>
          </details>
        );
      })}
      {!dryRun && (['failed', 'skipped'] as const).map((status) => {
        const left = items.filter((i) => i.status === status);
        return left.length > 0 && (
          <div key={status} role="alert">
            <p className="font-medium text-destructive">{t(`pages.templates.cleanup.list.${status}`, { count: left.length })}</p>
            <ul className="mt-1 max-h-60 list-disc overflow-y-auto pl-5 text-xs">{left.map((i) => <li key={`${i.kind}:${i.id}`} className="break-words">{pathOf(i)}{i.message && `: ${i.message}`}</li>)}</ul>
          </div>
        );
      })}
      {dryRun && people > 0 && <p className="text-amber-800 dark:text-amber-500">{t('pages.templates.cleanup.list.people', { count: people })}</p>}
      {dryRun && <FilesGone results={[result]} />}
      {dryRun && loginsUnknown && <p className="text-amber-800 dark:text-amber-500">{t('pages.templates.cleanup.list.logins')}</p>}
      {kept.length > 0 && (
        <details>
          <summary className="cursor-pointer">{t('pages.templates.cleanup.list.kept', { count: kept.length })}</summary>
          <ul className="mt-1 list-disc pl-5 text-xs text-muted-foreground">
            {kept.map((k) => <li key={`${k.kind}:${k.id}`} className="break-words">{k.name} ({t(`pages.snapshotCompare.kinds.${k.kind}`)}): {t(`pages.templates.cleanup.kept.${k.reason}`)}</li>)}
          </ul>
        </details>
      )}
      {references.length > 0 && (
        <details open={dryRun}>
          <summary className="cursor-pointer text-amber-800 dark:text-amber-500">{t('pages.templates.cleanup.list.references', { count: references.length })}</summary>
          <ul className="mt-1 max-h-60 list-disc overflow-y-auto pl-5 text-xs text-muted-foreground">
            {references.map((r) => <li key={`${r.kind}:${r.name}:${r.key}`} className="break-words">{placeLabel(t, r)} → {r.name}</li>)}
          </ul>
        </details>
      )}
    </div>
  );
}

/** TeamSpeak deletes a channel with its files, and no snapshot has them. */
export function FilesGone({ results }: { results: ServerCleanupResult[] }) {
  const { t } = useTranslation();
  return results.some((r) => r.items.some((i) => i.kind === 'channel' && i.action === 'delete')) && <p className="text-sm text-amber-800 dark:text-amber-500">{t('pages.templates.cleanup.list.files')}</p>;
}

/** `connection`: named too where several servers are asked for, which may have one name. */
export function TypeServerName({ id, name, connection, value, onChange, disabled }: { id: string; name: string; connection?: string; value: string; onChange: (v: string) => void; disabled?: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs break-words">{connection && `${connection}: `}{t('pages.templates.cleanup.confirm.type', { name })}</Label>
      <Input id={id} value={value} autoComplete="off" spellCheck={false} disabled={disabled} onChange={(e) => onChange(e.target.value)} data-testid="cleanup-name" />
    </div>
  );
}
