import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import i18n from '@/lib/i18n';
import { botsApi } from '@/api/bots.api';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { formatDuration } from '@/lib/flow-duration';

const P = 'pages.botEditor.executions.metrics';
const COLUMNS = ['runs', 'completed', 'failed', 'stopped', 'dropped'] as const;

/** How often the flow ran in the last 24 hours, 7 and 30 days, and with what outcome. */
export function FlowMetricsTable({ botId }: { botId: number }) {
  const { t } = useTranslation();
  const { data, error } = useQuery({ queryKey: ['bot-metrics', botId], queryFn: () => botsApi.metrics(botId), refetchInterval: 30_000 });
  if (!data) return error ? <LoadError error={error} /> : null;

  return (
    <div className="border-b border-border px-2 pb-3">
      <table className="w-full text-[10px] tabular-nums tracking-tight">
        <caption className="sr-only">{t(`${P}.title`)}</caption>
        <thead>
          <tr className="align-bottom text-muted-foreground">
            <th scope="col"><span className="sr-only">{t(`${P}.period`)}</span></th>
            {[...COLUMNS, 'avg'].map((c) => <th key={c} scope="col" className="pb-1 pl-1 text-right font-medium">{t(`${P}.${c}`)}</th>)}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((r) => (
            <tr key={r.days} className="border-t border-border/60">
              <th scope="row" className="whitespace-nowrap py-1 text-left font-medium">
                {r.days === 1 ? t(`${P}.day`) : t(`${P}.days`, { count: r.days })}{r.partial && '*'}
              </th>
              {COLUMNS.map((c) => <td key={c} className={`pl-1 text-right ${r[c] === 0 ? 'text-muted-foreground' : ''}`}>{r[c].toLocaleString(i18n.language)}</td>)}
              <td className="whitespace-nowrap pl-1 text-right">{r.avgMs === null ? '–' : formatDuration(r.avgMs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-1.5 px-1 text-[10px] text-muted-foreground">{t(`${P}.hint`)}</p>
      {data.since && (
        <p className="mt-1 px-1 text-[10px] text-muted-foreground">* {t(`${P}.partial`, { since: new Date(data.since).toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short' }) })}</p>
      )}
    </div>
  );
}
