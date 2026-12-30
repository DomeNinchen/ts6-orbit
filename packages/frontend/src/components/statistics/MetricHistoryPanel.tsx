import { useTranslation } from 'react-i18next';
import { Activity, ArrowDownToLine, ArrowUpFromLine, Gauge, LineChart, Timer, type LucideIcon } from 'lucide-react';
import type {
  BandwidthHistoryResponse,
  MetricKind,
  MetricPeak,
  PingHistoryResponse,
  QualityHistoryResponse,
  UserHistoryRange,
} from '@/api/statistics.api';
import type { ServerRef } from '@/hooks/use-servers';
import { useMetricHistory } from '@/hooks/use-user-history';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/shared/EmptyState';
import { PageLoader } from '@/components/shared/LoadingSpinner';
import { Kpi, RecordingOffNotice } from '@/components/statistics/history-chart-parts';
import { MetricHistoryChart } from '@/components/statistics/MetricHistoryChart';
import { formatMillis, formatRate } from '@/lib/metric-format';
import { formatDateTime, formatSeconds, type HistoryTimeZone } from '@/lib/user-history-time';
import { formatBytes, timeAgo } from '@/lib/utils';
import { errorReason } from '@/lib/ts-errors';

const DASH = '–';

// The download and upload arrows wear the colours of the two lines in the chart.
const DOWN_COLOR = 'hsl(var(--chart-1))';
const UP_COLOR = 'hsl(var(--chart-3))';

function Direction({ down, value, sub }: { down: boolean; value: string; sub?: string }) {
  const { t } = useTranslation();
  const Icon = down ? ArrowDownToLine : ArrowUpFromLine;
  return (
    <div className="min-w-0">
      <p className="flex items-center gap-1.5 font-mono-data text-sm font-bold leading-tight">
        <Icon className="h-3.5 w-3.5 shrink-0" style={{ color: down ? DOWN_COLOR : UP_COLOR }} aria-hidden="true" />
        <span className="sr-only">{t(`pages.serverStats.history.bandwidth.legend.${down ? 'down' : 'up'}`)}</span>
        <span className="truncate">{value}</span>
      </p>
      {sub && <p className="break-words pl-5 text-[11px] text-muted-foreground">{sub}</p>}
    </div>
  );
}

/** A figure that exists for both directions: download on one line, upload under it. */
function PairKpi({
  label,
  down,
  up,
  downSub,
  upSub,
  sub,
}: {
  label: string;
  down: string;
  up: string;
  downSub?: string;
  upSub?: string;
  sub?: string;
}) {
  return (
    <div className="min-w-0 space-y-1 p-4">
      <p className="break-words font-display text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">{label}</p>
      <Direction down value={down} sub={downSub} />
      <Direction down={false} value={up} sub={upSub} />
      {sub && <p className="break-words text-[11px] text-muted-foreground">{sub}</p>}
    </div>
  );
}

function BandwidthKpis({ data, tz, locale }: { data: BandwidthHistoryResponse; tz: HistoryTimeZone; locale: string }) {
  const { t } = useTranslation();
  const { stats } = data;
  const rate = (value: number | null) => (value !== null ? formatRate(value) : DASH);
  const peakTime = (peak: MetricPeak | null) => (peak ? formatDateTime(peak.at, tz, locale) : undefined);
  // The newest window is too old to mean "now" (nothing was measured for a while).
  const stale = stats.lastSampleAt !== null && stats.currentIn === null;

  return (
    <Card className="card-hero">
      <CardContent className="grid grid-cols-2 p-0 sm:grid-cols-3 lg:grid-cols-5">
        <PairKpi
          label={t('pages.serverStats.history.bandwidth.kpi.current')}
          down={rate(stats.currentIn)}
          up={rate(stats.currentOut)}
          sub={stale ? t('pages.serverStats.history.states.nodata') : undefined}
        />
        <PairKpi
          label={t('pages.serverStats.history.bandwidth.kpi.peak')}
          down={rate(stats.peakIn?.value ?? null)}
          up={rate(stats.peakOut?.value ?? null)}
          downSub={peakTime(stats.peakIn)}
          upSub={peakTime(stats.peakOut)}
        />
        <PairKpi
          label={t('pages.serverStats.history.bandwidth.kpi.average')}
          down={rate(stats.averageIn)}
          up={rate(stats.averageOut)}
          sub={t('pages.serverStats.history.kpi.averageHint')}
        />
        <PairKpi
          label={t('pages.serverStats.history.bandwidth.kpi.volume')}
          down={stats.averageIn !== null ? formatBytes(stats.totalIn) : DASH}
          up={stats.averageOut !== null ? formatBytes(stats.totalOut) : DASH}
          sub={t('pages.serverStats.history.kpi.averageHint')}
        />
        <Kpi
          label={t('pages.serverStats.history.kpi.lastSample')}
          value={stats.lastSampleAt !== null ? timeAgo(Math.floor(stats.lastSampleAt / 1000)) : DASH}
          sub={stats.lastSampleAt !== null ? formatDateTime(stats.lastSampleAt, tz, locale) : undefined}
        />
      </CardContent>
    </Card>
  );
}

function PingKpis({ data, tz, locale }: { data: PingHistoryResponse; tz: HistoryTimeZone; locale: string }) {
  const { t } = useTranslation();
  const { stats } = data;
  const stale = stats.lastSampleAt !== null && stats.current === null;

  return (
    <Card className="card-hero">
      <CardContent className="grid grid-cols-2 p-0 sm:grid-cols-3 lg:grid-cols-5">
        <Kpi
          label={t('pages.serverStats.history.ping.kpi.current')}
          value={stats.current !== null ? formatMillis(stats.current) : DASH}
          sub={stale ? t('pages.serverStats.history.states.nodata') : undefined}
        />
        <Kpi
          label={t('pages.serverStats.history.ping.kpi.peak')}
          value={stats.peak ? formatMillis(stats.peak.value) : DASH}
          sub={stats.peak ? formatDateTime(stats.peak.at, tz, locale) : undefined}
        />
        <Kpi
          label={t('pages.serverStats.history.ping.kpi.average')}
          value={stats.average !== null ? formatMillis(stats.average) : DASH}
          sub={t('pages.serverStats.history.kpi.averageHint')}
        />
        <Kpi
          label={t('pages.serverStats.history.ping.kpi.timeouts')}
          value={stats.timeoutShare !== null ? `${Number.parseFloat(stats.timeoutShare.toFixed(1))} %` : DASH}
          sub={t('pages.serverStats.history.ping.kpi.timeoutsCount', { count: stats.timeouts })}
          subClassName={stats.timeouts > 0 ? 'text-destructive' : undefined}
        />
        <Kpi
          label={t('pages.serverStats.history.kpi.lastSample')}
          value={stats.lastSampleAt !== null ? timeAgo(Math.floor(stats.lastSampleAt / 1000)) : DASH}
          sub={stats.lastSampleAt !== null ? formatDateTime(stats.lastSampleAt, tz, locale) : undefined}
        />
      </CardContent>
    </Card>
  );
}

const formatPercent = (value: number) => `${Number.parseFloat(value.toFixed(2))} %`;

function QualityKpis({ data, tz, locale }: { data: QualityHistoryResponse; tz: HistoryTimeZone; locale: string }) {
  const { t } = useTranslation();
  const { stats } = data;
  const k = (key: string, opts?: Record<string, unknown>) => t(`pages.serverStats.history.quality.kpi.${key}`, opts);

  return (
    <Card className="card-hero">
      <CardContent className="grid grid-cols-2 p-0 sm:grid-cols-3 lg:grid-cols-5">
        <Kpi
          label={k('current')}
          value={stats.currentLossSpeech !== null ? formatPercent(stats.currentLossSpeech) : DASH}
          sub={
            stats.currentClientPing !== null
              ? k('currentPing', { value: formatMillis(stats.currentClientPing) })
              : stats.lastSampleAt !== null
                ? k('noClients')
                : undefined
          }
        />
        <Kpi
          label={k('lossPeak')}
          value={stats.peakLossSpeech ? formatPercent(stats.peakLossSpeech.value) : DASH}
          sub={stats.peakLossSpeech ? formatDateTime(stats.peakLossSpeech.at, tz, locale) : undefined}
        />
        <Kpi
          label={k('lossAverage')}
          value={stats.averageLossSpeech !== null ? formatPercent(stats.averageLossSpeech) : DASH}
          sub={stats.averageLossTotal !== null ? k('lossTotal', { value: formatPercent(stats.averageLossTotal) }) : undefined}
        />
        <Kpi
          label={k('pingAverage')}
          value={stats.averageClientPing !== null ? formatMillis(stats.averageClientPing) : DASH}
          sub={stats.peakClientPing ? k('pingPeak', { value: formatMillis(stats.peakClientPing.value) }) : undefined}
        />
        <Kpi
          label={t('pages.serverStats.history.kpi.lastSample')}
          value={stats.lastSampleAt !== null ? timeAgo(Math.floor(stats.lastSampleAt / 1000)) : DASH}
          sub={stats.lastSampleAt !== null ? formatDateTime(stats.lastSampleAt, tz, locale) : undefined}
        />
      </CardContent>
    </Card>
  );
}

const METRIC_ICON: Record<MetricKind, LucideIcon> = { bandwidth: Activity, ping: Timer, quality: Gauge };

/** The History tab's body while the bandwidth or ping switch is on: the headline figures and the chart. */
export function MetricHistoryPanel({ server, metric, range, tz }: { server: ServerRef; metric: MetricKind; range: UserHistoryRange; tz: HistoryTimeZone }) {
  const { t, i18n } = useTranslation();
  const { data, isLoading, isError, error } = useMetricHistory(server, metric, range);
  const Icon = METRIC_ICON[metric];

  if (isLoading) return <PageLoader />;
  if (isError || !data) {
    return (
      <EmptyState
        icon={LineChart}
        title={t('pages.serverStats.history.loadFailed')}
        description={errorReason(error, t)}
      />
    );
  }

  const target = `${data.pingTarget.host}:${data.pingTarget.port}`;
  const title = t(`pages.serverStats.history.${data.metric}.chartTitle`, { target });

  return (
    <div className="space-y-4">
      {!data.recording && <RecordingOffNotice />}

      {data.metric === 'bandwidth' && <BandwidthKpis data={data} tz={tz} locale={i18n.language} />}
      {data.metric === 'ping' && <PingKpis data={data} tz={tz} locale={i18n.language} />}
      {data.metric === 'quality' && <QualityKpis data={data} tz={tz} locale={i18n.language} />}

      <Card className="card-hero">
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm font-medium">
            <Icon className="h-4 w-4 text-primary" /> {title}
            <span className="ml-auto text-[11px] font-normal text-muted-foreground">
              {t('pages.serverStats.history.pointSize', { size: formatSeconds(data.bucketSeconds) })}
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          {data.firstSampleAt === null ? (
            <EmptyState
              icon={Icon}
              className="py-10"
              title={t('pages.serverStats.history.noDataYet')}
              description={t('pages.serverStats.history.metricNoDataYetHint', { interval: formatSeconds(data.intervalSeconds) })}
            />
          ) : (
            <>
              <MetricHistoryChart data={data} tz={tz} />
              <p className="mt-3 text-[11px] text-muted-foreground">
                {t('pages.serverStats.history.metricRecordingSince', {
                  time: formatDateTime(data.firstSampleAt, tz, i18n.language),
                  interval: formatSeconds(data.intervalSeconds),
                })}
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {t(`pages.serverStats.history.${data.metric}.note`, { target })}
              </p>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
