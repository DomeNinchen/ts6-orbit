import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { SshSessionStatus, SystemSshRow } from '@ts6/common';
import { useSystemStatus } from '@/api/system.api';
import { ServerFrames } from '@/components/statistics/ServerFrames';
import { StateBadge, databaseState, engineState } from '@/components/system/SystemState';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useServersOverview, type OverviewPanel } from '@/hooks/use-dashboard';
import { useMusicBots } from '@/hooks/use-music-bots';
import { serverCapabilities, useAllServers, useServers } from '@/hooks/use-servers';
import i18n from '@/lib/i18n';
import { botCounts, partsOf, partsWithoutServer, type SystemParts } from '@/lib/system-parts';
import { errorReason } from '@/lib/ts-errors';
import { formatBytes, formatUptime } from '@/lib/utils';
import { useServerStore } from '@/stores/server.store';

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
    <div className="col-span-full grid grid-cols-subgrid items-center gap-y-1">
      <span className="text-sm text-muted-foreground">{label}</span>
      <div><StateBadge state={session.state} /></div>
      {session.detail && <p className="col-span-full text-xs text-muted-foreground break-words">{session.detail}</p>}
      {children}
    </div>
  );
}

const number = (n: number) => n.toLocaleString(i18n.language);

function SshSessions({ row }: { row: SystemSshRow }) {
  const { t } = useTranslation();
  return (
    // The states stand in one column whatever the names are, below the names where there is no room beside them.
    // The last track keeps the long texts below from widening that column.
    <div className="@container min-w-0">
      <div className="grid grid-cols-1 gap-x-2 gap-y-2 @3xs:grid-cols-[max-content_max-content_minmax(0,1fr)]">
        <SshSession label={t('pages.system.forFlows')} session={row.flows}>
          {row.flows.commandListeners > 0 && (
            <p className="col-span-full text-xs text-muted-foreground">
              {t('pages.system.commandListeners', { connected: row.flows.commandListenersConnected, total: row.flows.commandListeners })}
            </p>
          )}
        </SshSession>
        <SshSession label={t('pages.system.forJournal')} session={row.journal} />
      </div>
    </div>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </section>
  );
}

/** The TeamSpeak server itself, or why nothing is known about it. */
function TeamSpeakState({ server: { state, stats, failure, error } }: { server: OverviewPanel }) {
  const { t } = useTranslation();
  if (state === 'loading') return <p className="text-sm text-muted-foreground">{t('common.loading')}</p>;
  if (state === 'stopped') return <p className="text-sm text-muted-foreground">{t('pages.dashboard.stoppedTitle')}</p>;
  if (!stats) {
    // Neither: a connection without WebQuery, which was not asked.
    if (!failure && !error) return <p className="text-sm text-muted-foreground">{t('pages.settings.connections.noWebQueryHint')}</p>;
    return <Problem>{errorReason(failure ? { response: { data: failure } } : error, t)}</Problem>;
  }
  return (
    <>
      <Fact label={t('pages.system.version')}>{stats.version.split(' ')[0]}</Fact>
      <Fact label={t('pages.system.uptime')}>{formatUptime(stats.uptime)}</Fact>
      <Fact label={t('pages.dashboard.ping')}>{stats.ping < 0 ? t('pages.dashboard.timeout') : `${stats.ping} ms`}</Fact>
    </>
  );
}

/** What is there once per virtual server. `botsError`: why the music bots are not known. */
function ServerParts({ server, parts, databaseReachable, botsLoaded, botsError }: { server: OverviewPanel; parts: SystemParts; databaseReachable: boolean; botsLoaded: boolean; botsError: unknown }) {
  const { t } = useTranslation();
  const dropped = parts.flows.reduce((sum, f) => sum + f.dropped24h, 0);
  const bots = botCounts(parts.bots);
  return (
    <div className="grid gap-x-8 gap-y-5 sm:grid-cols-2 xl:grid-cols-[1fr_1.3fr_1fr_1fr]">
      <Part title={t('pages.system.teamSpeak')}><TeamSpeakState server={server} /></Part>
      <Part title={t('pages.system.ssh')}>
        {/* Without the database it is not known which connections there are; one that is switched off has no sessions. */}
        {parts.ssh.length === 0 && <p className="text-sm text-muted-foreground">{t(databaseReachable ? 'pages.system.state.unused' : 'pages.system.unknown')}</p>}
        {parts.ssh.map((row) => (
          <div key={row.sid} className="space-y-2">
            {server.sid === null && row.sid !== null && <p className="text-xs font-medium">{t('pages.system.virtualServer', { id: row.sid })}</p>}
            <SshSessions row={row} />
          </div>
        ))}
      </Part>
      <Part title={t('pages.system.forFlows')}>
        <Fact label={t('pages.system.activeFlows')}>{number(parts.flows.reduce((sum, f) => sum + f.flows, 0))}</Fact>
        <Fact label={t('pages.system.dropped24h')}>{databaseReachable ? number(dropped) : t('pages.system.unknown')}</Fact>
      </Part>
      <Part title={t('nav.items.musicBots')}>
        {!botsLoaded && (botsError ? <Problem>{errorReason(botsError, t)}</Problem> : <p className="text-sm text-muted-foreground">{t('common.loading')}</p>)}
        {botsLoaded && (['connected', 'reconnecting', 'disconnected'] as const).map((state) => (
          <Fact key={state} label={t(`pages.system.bots.${state}`)}>{number(bots[state])}</Fact>
        ))}
      </Part>
    </div>
  );
}

/** Flows and music bots whose virtual server is gone: they count in the totals, but no server below shows them. */
function WithoutServer({ parts, nameOf }: { parts: SystemParts; nameOf: (configId: number) => string }) {
  const { t } = useTranslation();
  if (parts.ssh.length + parts.flows.length + parts.bots.length === 0) return null;
  const servers = new Map([...parts.ssh, ...parts.flows].map(({ configId, sid }) => [`${configId}:${sid}`, { configId, sid }]));
  return (
    <Section title={t('pages.system.withoutServer')} hint={t('pages.system.withoutServerHint')}>
      <ul className="divide-y divide-border">
        {[...servers].map(([key, { configId, sid }]) => {
          const isHere = (r: { configId: number; sid: number | null }) => r.configId === configId && r.sid === sid;
          const flows = parts.flows.find(isHere);
          return (
            <li key={key} className="grid gap-x-8 gap-y-3 py-3 sm:grid-cols-2 xl:grid-cols-3">
              <div className="min-w-0 text-sm">
                <p className="font-medium break-words">{nameOf(configId)}</p>
                <p className="text-xs text-muted-foreground">{t('pages.system.virtualServer', { id: sid })}</p>
              </div>
              <div className="space-y-2">
                <Fact label={t('pages.system.activeFlows')}>{number(flows?.flows ?? 0)}</Fact>
                <Fact label={t('pages.system.dropped24h')}>{number(flows?.dropped24h ?? 0)}</Fact>
              </div>
              {parts.ssh.filter(isHere).map((row) => <SshSessions key={row.sid} row={row} />)}
            </li>
          );
        })}
        {parts.bots.map((bot) => (
          <li key={bot.id} className="grid gap-x-8 gap-y-3 py-3 sm:grid-cols-2 xl:grid-cols-3">
            <div className="min-w-0 text-sm">
              <p className="font-medium break-words">{nameOf(bot.serverConfigId)}</p>
              <p className="text-xs text-muted-foreground">{t('pages.system.voicePort', { port: bot.voicePort })}</p>
            </div>
            <Fact label={t('pages.system.musicBot')}>{bot.name}</Fact>
          </li>
        ))}
      </ul>
    </Section>
  );
}

/** How the manager is doing: what there is once per installation, then what there is per virtual server, for the chosen one or for all (#731). Admin-only. */
export default function System() {
  const { t } = useTranslation();
  const { data, error } = useSystemStatus();
  const all = useAllServers();
  const { selectedConfigId, selectedSid } = useServerStore();
  const { data: connections } = useServers();
  const read = useServersOverview(all ? null : selectedConfigId);
  const { data: bots, error: botsError } = useMusicBots();
  if (!data) return error ? <LoadError error={error} /> : <PageLoader />;
  const { database, flowEngine, sidecar, ssh, process } = data;

  const inScope = (Array.isArray(connections) ? connections : []).filter((c: any) => all || c.id === selectedConfigId);
  const servers = read && [...read, ...inScope.filter((c: any) => !serverCapabilities(c).hasWebQuery)
    .map((c: any): OverviewPanel => ({ configId: c.id, connection: c.name, sid: null, port: null, name: c.name, state: 'unknown', stats: null }))];
  const parts: SystemParts = { ssh, flows: flowEngine.servers, bots: Array.isArray(bots) ? bots : [] };

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-xl font-semibold">{t('pages.system.title')}</h1>
        <p className="text-xs text-muted-foreground mt-1">{t('pages.system.subtitle')}</p>
      </div>
      {/* The figures below are the last ones that arrived. */}
      {error && <LoadError error={error} />}

      <section className="space-y-4">
        <div>
          <h2 className="font-semibold">{t('pages.system.shared')}</h2>
          <p className="text-xs text-muted-foreground mt-1">{t('pages.system.sharedHint')}</p>
        </div>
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
        <WithoutServer parts={partsWithoutServer(servers ?? [], parts)} nameOf={(id) => inScope.find((c: any) => c.id === id)?.name ?? t('pages.botList.serverHash', { id })} />
      </section>

      <section className="space-y-4">
        <div>
          <h2 className="font-semibold">{t('pages.system.perServer')}</h2>
          <p className="text-xs text-muted-foreground mt-1">{t('pages.system.sshHint')}</p>
        </div>
        <ServerFrames servers={servers?.filter(({ sid }) => all || sid === null || !selectedSid || sid === selectedSid)} to="/dashboard">
          {(server) => <ServerParts server={server} parts={partsOf(server, parts)} databaseReachable={database.reachable} botsLoaded={!!bots} botsError={botsError} />}
        </ServerFrames>
      </section>
    </div>
  );
}
