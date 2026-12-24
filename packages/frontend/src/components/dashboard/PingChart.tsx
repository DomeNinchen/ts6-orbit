import { useTranslation } from 'react-i18next';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip as ReTooltip, XAxis, YAxis } from 'recharts';
import { useBandwidthHistory } from '@/hooks/use-dashboard';
import { AXIS_TICK, isolatedDot } from '@/components/statistics/history-chart-parts';
import { formatMillis, formatMillisTick, niceScale } from '@/lib/metric-format';
import { cn } from '@/lib/utils';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { formatSampleTime, type BandwidthSample } from './BandwidthTile';

const LINE = 'hsl(var(--chart-4))';

interface PingChartProps {
  /** Adds the ms scale and grid lines; without it the chart is just the line. */
  axis?: boolean;
  /** Sets the height. */
  className?: string;
}

/** The ping of the last 20 minutes. Hovering names every single measurement; one without an answer is a gap in the line. */
export function PingChart({ axis = false, className }: PingChartProps) {
  const { t, i18n } = useTranslation();
  const { data, error } = useBandwidthHistory();
  const rows = ((data ?? []) as BandwidthSample[]).map((s) => ({ t: s.timestamp, ping: s.ping == null || s.ping < 0 ? null : s.ping }));
  if (error && !data) return axis ? <LoadError error={error} /> : null;
  if (rows.length < 2) return axis ? <p className="text-sm text-muted-foreground">{t('pages.dashboard.collectingData')}</p> : null;

  // At least 2 ms high, so a local server's 0-1 ms does not fill the whole height.
  const scale = niceScale(Math.max(2, ...rows.map((r) => r.ping ?? 0)), 2);

  return (
    <div className={cn('w-full', className)}>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={rows} margin={axis ? { top: 6, right: 6, bottom: 6, left: 0 } : { top: 2, right: 2, bottom: 2, left: 2 }}>
          {axis && <CartesianGrid vertical={false} stroke="hsl(var(--border))" strokeDasharray="3 3" />}
          <XAxis dataKey="t" type="number" scale="time" domain={['dataMin', 'dataMax']} hide />
          <YAxis hide={!axis} domain={[0, scale.max]} ticks={scale.ticks} interval={0} tickFormatter={formatMillisTick} tick={AXIS_TICK} axisLine={false} tickLine={false} width={48} />
          <ReTooltip
            // Above the line: the card cuts off whatever sticks out of it.
            position={{ y: -46 }}
            allowEscapeViewBox={{ y: true }}
            filterNull={false}
            isAnimationActive={false}
            content={({ active, label }) => {
              const row = active ? rows.find((r) => r.t === label) : undefined;
              return row && (
                <div className="rounded-md border border-border bg-popover px-2 py-1 text-center font-mono-data text-xs text-popover-foreground shadow-md">
                  <p className={cn('font-bold', row.ping === null && 'text-destructive')}>{row.ping === null ? t('pages.dashboard.timeout') : formatMillis(row.ping)}</p>
                  <p className="text-[10px] text-muted-foreground">{formatSampleTime(row.t, i18n.language)}</p>
                </div>
              );
            }}
          />
          <Line dataKey="ping" stroke={LINE} strokeWidth={2} dot={isolatedDot(rows, 'ping', LINE)} activeDot={{ r: 3.5 }} connectNulls={false} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
