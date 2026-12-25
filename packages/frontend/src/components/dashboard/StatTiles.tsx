import { useTranslation } from 'react-i18next';
import { Activity, Clock, Hash } from 'lucide-react';
import { useDashboard } from '@/hooks/use-dashboard';
import { Card, CardContent } from '@/components/ui/card';
import { formatUptime, cn } from '@/lib/utils';
import { PingChart } from './PingChart';
import type { TileProps } from './tile-types';

interface StatCellProps {
  icon: React.ElementType;
  label: string;
  value: string | number;
  sub?: string;
  accentColor?: string;
  /** Small inline history chart, e.g. the last 20min of ping. */
  chart?: React.ReactNode;
}

/** The body of one single-number tile: label, value, optional sub line and history line. */
export function StatCell({ icon: Icon, label, value, sub, accentColor = 'text-foreground', chart }: StatCellProps) {
  return (
    <div className="flex w-full items-center justify-between gap-3 p-5">
      <div className="min-w-0 flex-1">
        <p className="font-display text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">{label}</p>
        <p className={`break-words text-lg font-bold font-mono-data leading-tight ${accentColor}`}>{value}</p>
        {sub && <p className="break-words text-[11px] text-muted-foreground">{sub}</p>}
        {chart && <div className="mt-1.5">{chart}</div>}
      </div>
      <Icon className={`h-4 w-4 shrink-0 ${accentColor}`} />
    </div>
  );
}

/** The online/max readout - an arc gauge driven by the real ratio, not decorative. */
function ArcGauge({ percent }: { percent: number }) {
  const radius = 78;
  const arcLength = Math.PI * radius;
  const clamped = Math.max(0, Math.min(1, Number.isFinite(percent) ? percent : 0));
  const d = `M22 107 A${radius} ${radius} 0 0 1 178 107`;
  return (
    <svg width="200" height="115" viewBox="0 0 200 115" className="overflow-visible">
      <path d={d} fill="none" style={{ stroke: 'hsl(var(--secondary))' }} strokeWidth="14" strokeLinecap="round" />
      <path
        d={d}
        fill="none"
        style={{ stroke: 'hsl(var(--primary-text))' }}
        strokeWidth="14"
        strokeLinecap="round"
        strokeDasharray={arcLength}
        strokeDashoffset={arcLength * (1 - clamped)}
      />
    </svg>
  );
}

/** Who is online out of the slots, as the arc with its number. */
export function OnlineGauge({ online, max }: { online: number; max: number }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col items-center text-center">
      <p className="font-display text-xs font-semibold uppercase tracking-widest text-muted-foreground">{t('pages.dashboard.onlineUsers')}</p>
      <ArcGauge percent={max ? online / max : 0} />
      <p className="text-4xl font-bold font-mono-data text-primary -mt-4">
        {online}<span className="text-lg font-medium text-muted-foreground">/{max}</span>
      </p>
      <p className="text-[11px] text-muted-foreground mt-1">{t('pages.dashboard.ofSlots', { max })}</p>
    </div>
  );
}

export function OnlineUsersTile({ className }: TileProps) {
  const { data } = useDashboard();
  if (!data) return null;
  return (
    <Card className={cn('card-hero', className)}>
      <CardContent className="p-6 flex h-full items-center justify-center">
        <OnlineGauge online={data.onlineUsers} max={data.maxClients} />
      </CardContent>
    </Card>
  );
}

export function ChannelsTile({ className }: TileProps) {
  const { t } = useTranslation();
  const { data } = useDashboard();
  if (!data) return null;
  return (
    <Card className={cn('card-hero', className)}>
      <CardContent className="p-0 flex h-full">
        <StatCell icon={Hash} label={t('pages.dashboard.channels')} value={data.channelCount} accentColor="text-violet-800 dark:text-violet-300" />
      </CardContent>
    </Card>
  );
}

export function UptimeTile({ className }: TileProps) {
  const { t } = useTranslation();
  const { data } = useDashboard();
  if (!data) return null;
  return (
    <Card className={cn('card-hero', className)}>
      <CardContent className="p-0 flex h-full">
        <StatCell icon={Clock} label={t('pages.dashboard.uptime')} value={formatUptime(data.uptime)} accentColor="text-emerald-800 dark:text-emerald-400" />
      </CardContent>
    </Card>
  );
}

/** The current ping and the host it is measured to. */
export function PingCell({ ping, target, chart }: { ping: number; target: string | null; chart?: React.ReactNode }) {
  const { t } = useTranslation();
  return (
    <StatCell
      icon={Activity}
      label={t('pages.dashboard.ping')}
      value={ping < 0 ? t('pages.dashboard.timeout') : `${ping}ms`}
      sub={target ? `→ ${target}` : undefined}
      accentColor={ping < 0 ? 'text-destructive' : 'text-amber-800 dark:text-amber-400'}
      chart={chart}
    />
  );
}

export function PingTile({ className }: TileProps) {
  const { data } = useDashboard();
  if (!data) return null;
  return (
    <Card className={cn('card-hero', className)}>
      <CardContent className="p-0 flex h-full">
        <PingCell ping={data.ping} target={data.pingTarget} chart={<PingChart className="h-7" />} />
      </CardContent>
    </Card>
  );
}
