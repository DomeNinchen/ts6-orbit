import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { SshSessionStatus } from '@ts6/common';
import { useSystemStatus } from '@/api/system.api';
import { StateBadge, databaseState, engineState } from '@/components/system/SystemState';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import i18n from '@/lib/i18n';
import { formatBytes, formatUptime } from '@/lib/utils';

function Section({ title, badge, hint, children }: { title: string; badge?: ReactNode; hint?: string; children?: ReactNode }) {
  return (
    <Card className="card-hero">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-3">
          <CardTitle className="text-sm font-medium">{title}</CardTitle>
          {badge}
        </div>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </CardHeader>
      {children && <CardContent className="space-y-2">{children}</CardContent>}
    </Card>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-mono-data text-right">{children}</span>
    </div>
  );
}

const Problem = ({ children }: { children: ReactNode }) => <p className="text-xs text-destructive break-words">{children}</p>;

/** What uses the event connection of a virtual server, how it is doing, and why it is not connected. */
function SshSession({ label, session, children }: { label: string; session: SshSessionStatus; children?: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">{label}</span>
        <StateBadge state={session.state} />
      </div>
      {session.detail && <p className="text-xs text-muted-foreground break-words">{session.detail}</p>}
      {children}
    </div>
  );
}

/** How the manager itself is doing: database, flow engine, streaming sidecar, SSH event connections, its own process. Admin-only. */
export default function System() {
  const { t } = useTranslation();
  const { data, error } = useSystemStatus();
  if (!data) return error ? <LoadError error={error} /> : <PageLoader />;
  const { database, flowEngine, sidecar, ssh, process } = data;
  const number = (n: number) => n.toLocaleString(i18n.language);

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold">{t('pages.system.title')}</h1>
        <p className="text-xs text-muted-foreground mt-1">{t('pages.system.subtitle')}</p>
      </div>
      {/* The figures below are the last ones that arrived. */}
      {error && <LoadError error={error} />}

      <div className="grid gap-4 md:grid-cols-2">
        <Section title={t('pages.system.database')} badge={<StateBadge state={databaseState(database)} />}>
          {database.error && <Problem>{database.error}</Problem>}
          <Fact label={t('pages.system.size')}>{formatBytes(database.sizeBytes)}</Fact>
          <Fact label={t('pages.system.freeSpace')}>{database.freeBytes === null ? t('pages.system.unknown') : formatBytes(database.freeBytes)}</Fact>
        </Section>

        <Section title={t('pages.system.flowEngine')} badge={<StateBadge state={engineState(flowEngine)} />}>
          <Fact label={t('pages.system.activeFlows')}>{number(flowEngine.flows)}</Fact>
          <Fact label={t('pages.system.dropped24h')}>{database.reachable ? number(flowEngine.dropped24h) : t('pages.system.unknown')}</Fact>
          <p className="text-xs text-muted-foreground">{t('pages.system.droppedHint')}</p>
        </Section>

        <Section title={t('pages.system.sidecar')} badge={<StateBadge state={sidecar.state} />}>
          {sidecar.detail && <Problem>{sidecar.detail}</Problem>}
          {sidecar.state !== 'running' && <p className="text-xs text-muted-foreground">{t(`pages.system.sidecarHint.${sidecar.state}`)}</p>}
          {sidecar.state === 'running' && <Fact label={t('pages.system.version')}>{sidecar.version ?? t('pages.system.unknown')}</Fact>}
        </Section>

        <Section title={t('pages.system.process')} hint={t('pages.system.processHint')}>
          <Fact label={t('pages.system.memory')}>{formatBytes(process.rssBytes)}</Fact>
          <Fact label={t('pages.system.cpu')}>{process.cpuPercent === null ? t('pages.system.measuring') : `${number(process.cpuPercent)} %`}</Fact>
          <Fact label={t('pages.system.uptime')}>{formatUptime(process.uptimeSeconds)}</Fact>
          <Fact label={t('pages.system.version')}>{process.version ?? t('pages.system.unknown')}</Fact>
        </Section>
      </div>

      <Section title={t('pages.system.ssh')} hint={t('pages.system.sshHint')}>
        {/* Without the database it is not known which connections there are. */}
        {ssh.length === 0 && <p className="text-sm text-muted-foreground">{t(database.reachable ? 'pages.system.noConnections' : 'pages.system.unknown')}</p>}
        <ul className="divide-y divide-border">
          {ssh.map((row) => (
            <li key={`${row.configId}:${row.sid}`} className="grid gap-3 py-3 sm:grid-cols-3">
              <div className="min-w-0 text-sm">
                <p className="font-medium break-words">{row.connectionName}</p>
                {row.sid !== null && <p className="text-xs text-muted-foreground">{t('pages.system.virtualServer', { id: row.sid })}</p>}
              </div>
              <SshSession label={t('pages.system.forFlows')} session={row.flows}>
                {row.flows.commandListeners > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {t('pages.system.commandListeners', { connected: row.flows.commandListenersConnected, total: row.flows.commandListeners })}
                  </p>
                )}
              </SshSession>
              <SshSession label={t('pages.system.forJournal')} session={row.journal} />
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}
