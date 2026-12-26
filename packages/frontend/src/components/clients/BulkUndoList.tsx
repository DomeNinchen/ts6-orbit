import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import i18n from '@/lib/i18n';
import { bulkUndoApi } from '@/api/bulk-undo.api';
import { useServerStore } from '@/stores/server.store';
import { BULK_ACTION_LABEL, BulkUndoStatus } from '@/components/shared/BulkUndo';
import { LoadError } from '@/components/shared/LoadingSpinner';

/** The user's own bulk actions of the last 24 hours (R9 stage 4), for everyone who cannot open the change log. */
export function BulkUndoList() {
  const { t } = useTranslation();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const { data, error } = useQuery({
    queryKey: ['bulk-undo', c, s],
    queryFn: () => bulkUndoApi.list(c!, s!),
    enabled: !!c && !!s,
  });
  if (error && !data) return <LoadError error={error} />;
  if (!data?.length) return null;

  return (
    <details className="card-hero rounded-md border border-border px-4 py-2.5 text-sm" data-testid="bulk-undo-list">
      <summary className="cursor-pointer font-medium">{t('components.bulkUndo.own', { count: data.length })}</summary>
      <ul className="mt-2 max-h-72 divide-y divide-border overflow-auto">
        {data.map((entry) => {
          const names = entry.targets.join(', ');
          return (
            <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div className="min-w-0">
                <p>
                  {t(BULK_ACTION_LABEL[entry.action])}
                  <span className="ml-2 text-xs text-muted-foreground">{new Date(entry.createdAt).toLocaleString(i18n.language)}</span>
                </p>
                <p className="line-clamp-2 break-words text-xs text-muted-foreground" title={names}>{names}</p>
              </div>
              <BulkUndoStatus
                target={{ configId: c!, sid: s!, id: entry.id }}
                undo={entry.undoneAt ? { undoneAt: entry.undoneAt, undoneBy: entry.undoneBy! } : { until: entry.expiresAt }}
              />
            </li>
          );
        })}
      </ul>
    </details>
  );
}
