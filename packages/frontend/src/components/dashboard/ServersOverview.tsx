import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { Server } from 'lucide-react';
import { useServersOverview, type OverviewPanel } from '@/hooks/use-dashboard';
import { useServerStore } from '@/stores/server.store';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/shared/EmptyState';
import { LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { formatUptime } from '@/lib/utils';
import { ServerStatus } from './ServerStatus';

/** A server's name, which opens that server alone (on the page `to`, unless it is this one), with its status and, where it differs, the name of its connection. */
export function ServerHeading({ server, to }: { server: OverviewPanel; to?: string }) {
  const navigate = useNavigate();
  const { setServer, setAllServers } = useServerStore();
  const { configId, connection, sid, name, state } = server;
  return (
    <div>
      <div className="flex items-start justify-between gap-3">
        <h2 className="min-w-0 wrap-anywhere font-semibold lounge:font-display lounge:text-2xl lounge:leading-tight">
          <button
            type="button"
            className="text-left underline-offset-4 hover:underline"
            onClick={() => { setServer(configId, sid ?? undefined); setAllServers(false); if (to) navigate(to); }}
          >
            {name}
          </button>
        </h2>
        {state !== 'loading' && state !== 'unknown' && <ServerStatus online={state === 'online'} />}
      </div>
      {/* Several connections often carry the same default server name. */}
      {connection !== name && <p className="mt-0.5 break-words text-xs text-muted-foreground">{connection}</p>}
    </div>
  );
}

/** What stands in for the figures of a server that has none (yet). */
export function NoFigures({ state }: { state: OverviewPanel['state'] }) {
  const { t } = useTranslation();
  if (state === 'loading') return <LoadingSpinner className="py-6" />;
  return (
    <p className="mt-3 text-sm text-muted-foreground">
      {t(state === 'stopped' ? 'pages.dashboard.stoppedTitle' : 'pages.dashboard.connectionFailedTitle')}
    </p>
  );
}

function ServerPanel({ panel }: { panel: OverviewPanel }) {
  const { t } = useTranslation();
  const { state, stats } = panel;
  const facts = stats && [
    [t('pages.dashboard.channels'), stats.channelCount],
    [t('pages.dashboard.uptime'), formatUptime(stats.uptime)],
    [t('pages.dashboard.ping'), stats.ping < 0 ? t('pages.dashboard.timeout') : `${stats.ping} ms`],
    [t('pages.dashboard.serverVersion'), stats.version.split(' ')[0]],
  ];
  return (
    <Card className="min-w-0">
      <CardContent className="p-5 lounge:px-0 lounge:pb-0 lounge:pt-4">
        <ServerHeading server={panel} />
        {stats && facts ? (
          <>
            <p className="mt-3 font-mono-data text-3xl font-bold leading-none text-primary">
              {stats.onlineUsers}<span className="text-base font-medium text-muted-foreground">/{stats.maxClients}</span>
              <span className="ml-2 font-sans text-xs font-normal text-muted-foreground">{t('pages.dashboard.onlineUsers')}</span>
            </p>
            <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-2 text-sm">
              {facts.map(([label, value]) => (
                <div key={label} className="min-w-0">
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="break-words font-mono-data">{value}</dd>
                </div>
              ))}
            </dl>
          </>
        ) : <NoFigures state={state} />}
      </CardContent>
    </Card>
  );
}

/** Every virtual server the user may see, on every connection, each in a small panel of its own. */
export function ServersOverview() {
  const { t } = useTranslation();
  const panels = useServersOverview();
  if (!panels) return <LoadingSpinner />;
  if (panels.length === 0) return <EmptyState icon={Server} title={t('pages.noServerSelected')} description={t('pages.dashboard.noServerDescription')} />;
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3 lounge:gap-x-10 lounge:gap-y-8">
      {panels.map((panel) => <ServerPanel key={`${panel.configId}:${panel.sid}`} panel={panel} />)}
    </div>
  );
}
