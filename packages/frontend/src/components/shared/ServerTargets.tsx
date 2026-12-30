import { useTranslation } from 'react-i18next';
import type { useServerTargets } from '@/hooks/use-server-targets';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { TickGroup } from '@/components/shared/TickGroup';

/** Ticks virtual servers, also across connections. A stopped one cannot be ticked. */
export function ServerTargets({ list: { groups, loaded, error }, ticked, onTick, disabled, testId }: {
  list: ReturnType<typeof useServerTargets>; ticked: ReadonlySet<string>; onTick: (keys: string[], on: boolean) => void; disabled: boolean; testId: string;
}) {
  const { t } = useTranslation();
  return (
    <>
      {error && <LoadError error={error} />}
      {loaded && groups.length === 0 && <p className="text-sm text-muted-foreground">{t('pages.misc.messageNoServers')}</p>}
      <div className="max-h-60 space-y-3 overflow-y-auto" data-testid={testId}>
        {groups.map((g) => (
          <TickGroup key={g.id} name={g.name} allLabel={t('pages.misc.messageAllOf', { name: g.name })} ticked={ticked} onTick={onTick} disabled={disabled} error={g.error}
            items={g.servers.map((s) => ({ key: s.key, name: s.name, off: s.running ? undefined : t('pages.misc.messageStopped') }))} />
        ))}
      </div>
    </>
  );
}
