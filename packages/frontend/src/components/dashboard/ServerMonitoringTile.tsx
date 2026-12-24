import { useTranslation } from 'react-i18next';
import { Clock } from 'lucide-react';
import { useDashboard } from '@/hooks/use-dashboard';
import { Card, CardContent } from '@/components/ui/card';
import { formatUptime, cn } from '@/lib/utils';
import { PingChart } from './PingChart';
import { ServerStatus } from './ServerStatus';
import { OnlineGauge, PingCell, StatCell } from './StatTiles';
import type { TileProps } from './tile-types';

/** The server at a glance in one card: online users, version, platform, channels, uptime and ping with its history. */
export function ServerMonitoringTile({ className }: TileProps) {
  const { t } = useTranslation();
  const { data, error } = useDashboard();
  if (!data) return null;
  const facts = [
    [t('pages.dashboard.serverVersion'), data.version?.split(' ')[0]],
    [t('pages.dashboard.platform'), data.platform],
    [t('pages.dashboard.channels'), data.channelCount],
  ];
  // Laid out by the card's own width, not the window's: the tile can take a third of the row, two thirds or all of it.
  return (
    <Card className={cn('card-hero @container', className)}>
      <CardContent className="p-0">
        <div className="grid items-center gap-x-10 gap-y-4 p-6 @lg:grid-cols-[auto_minmax(0,1fr)] lounge:px-0">
          <OnlineGauge online={data.onlineUsers} max={data.maxClients} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-2">
              <p className="min-w-0 break-words font-semibold">{data.serverName}</p>
              <ServerStatus online={!error} />
            </div>
            <dl className="text-sm">
              {facts.map(([label, value]) => (
                <div key={label} className="flex items-center justify-between gap-4 border-b border-border py-2.5">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="min-w-0 break-words text-right font-mono-data">{value}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
        <div className="grid border-t border-border @xs:grid-cols-2 @2xl:grid-cols-[auto_fit-content(16rem)_minmax(0,1fr)] lounge:[&>:first-child>*]:pl-0 lounge:@max-xs:[&>*>*]:pl-0">
          <div className="flex border-border @xs:border-r">
            <StatCell icon={Clock} label={t('pages.dashboard.uptime')} value={formatUptime(data.uptime)} accentColor="text-emerald-800 dark:text-emerald-400" />
          </div>
          <div className="flex border-t border-border @xs:border-t-0 @2xl:border-r">
            <PingCell ping={data.ping} target={data.pingTarget} />
          </div>
          <div className="flex items-center border-t border-border p-5 @xs:col-span-2 @2xl:col-span-1 @2xl:border-t-0">
            <PingChart axis className="h-20" />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
