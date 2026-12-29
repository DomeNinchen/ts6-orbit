import { useTranslation } from 'react-i18next';
import { isWarningActive, type PortalWarningEntry } from '@ts6/common';
import { Badge } from '@/components/ui/badge';
import { useDate, useLive } from '../live';
import { PortalLoading, PortalMessage, PortalPage } from '../ui';

/** "Own warnings" (#706): what the team warned for and until when it counts. */
export default function WarningsPage() {
  const { t } = useTranslation();
  const date = useDate();
  const { data, error } = useLive<PortalWarningEntry[]>('/warnings');
  if (error) return <PortalMessage>{error}</PortalMessage>;
  if (!data) return <PortalLoading />;
  return (
    <PortalPage title={t('portal.features.warnings.name')}>
      <div className="space-y-5 text-sm">
        {data.length === 0 ? <p className="text-muted-foreground">{t('portal.warnings.none')}</p> : (
          <ul className="divide-y divide-border border-y border-border">
            {data.map((w) => {
              const state = isWarningActive(w) ? 'active' : w.liftedAt ? 'lifted' : 'expired';
              return (
                <li key={w.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2.5">
                  <div className="min-w-0 flex-1 basis-40">
                    <p className="whitespace-pre-wrap break-words font-medium">{w.reason}</p>
                    <p className="text-xs text-muted-foreground">{t('portal.warnings.given', { date: date(w.createdAt) })}</p>
                    <p className="text-xs text-muted-foreground">
                      {state === 'lifted' ? t('portal.warnings.liftedAt', { date: date(w.liftedAt!) }) : w.expiresAt ? t(`portal.warnings.${state}At`, { date: date(w.expiresAt) }) : t('portal.warnings.permanent')}
                    </p>
                  </div>
                  <Badge variant={state === 'active' ? 'warning' : 'secondary'} className="whitespace-nowrap">{t(`portal.warnings.${state}`)}</Badge>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </PortalPage>
  );
}
