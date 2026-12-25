import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PortalRankView } from '@ts6/common';
import { Progress } from '@/components/ui/progress';
import { portalHttp } from '../portal-api';
import { PortalLoading, PortalMessage, PortalPage, usePortalErrorText } from '../ui';

const hoursText = (h: number) => (Math.round(h * 10) / 10).toLocaleString(undefined, { maximumFractionDigits: 1 });

/** "Rank" (roadmap #39): the own active time and progress, and the top 10 when the admin switched it on. */
export default function RankPage() {
  const { t } = useTranslation();
  const errorText = usePortalErrorText();
  const [view, setView] = useState<PortalRankView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    portalHttp.get('/rank').then((r) => setView(r.data)).catch((err) => setLoadError(errorText(err, 'feature')));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (loadError) return <PortalMessage>{loadError}</PortalMessage>;
  if (!view) return <PortalLoading />;

  return (
    <PortalPage title={t('portal.features.rank.name')}>
      <div className="space-y-5 text-sm">
        {!view.running && <p className="text-muted-foreground">{t('portal.rank.notRunning')}</p>}
        {view.excluded ? (
          <p>{t('portal.rank.excluded')}</p>
        ) : (
          <section className="space-y-3" aria-labelledby="portal-rank-own">
            <h2 id="portal-rank-own" className="sr-only">{t('portal.rank.ownTitle')}</h2>
            <p className="text-2xl font-semibold tabular-nums">{t('portal.rank.hours', { hours: hoursText(view.hours) })}</p>
            <p>
              {view.tier ? t('portal.rank.tier', { name: view.tier.name }) : t('portal.rank.noTier')}
              {view.place !== null && <span className="text-muted-foreground">{' · '}{t('portal.rank.place', { place: view.place })}</span>}
            </p>
            {view.next ? (
              <div className="space-y-1">
                <Progress value={Math.round(view.share * 100)} aria-label={t('portal.rank.progressLabel', { name: view.next.name })} />
                <p className="text-muted-foreground">{t('portal.rank.next', { name: view.next.name, hours: hoursText(Math.max(0, view.next.hours - view.hours)) })}</p>
              </div>
            ) : view.tier && <p className="text-muted-foreground">{t('portal.rank.top')}</p>}
            <p className="text-xs text-muted-foreground">{t('portal.rank.howCounted')}</p>
          </section>
        )}
        {view.leaderboard && (
          <section className="space-y-2" aria-labelledby="portal-rank-board">
            <h2 id="portal-rank-board" className="font-medium">{t('portal.rank.leaderboard')}</h2>
            {view.leaderboard.length === 0 ? (
              <p className="text-muted-foreground">{t('portal.rank.leaderboardEmpty')}</p>
            ) : (
              <ol className="divide-y divide-border rounded-md border border-border">
                {view.leaderboard.map((e) => (
                  <li key={e.place} className={`flex items-center gap-3 px-3 py-2 ${e.me ? 'bg-primary/10 font-medium shadow-[inset_2px_0_0_var(--color-primary-text)]' : ''}`} aria-current={e.me ? 'true' : undefined}>
                    <span className="w-6 shrink-0 text-right tabular-nums text-muted-foreground">{e.place}.</span>
                    <span className="min-w-0 flex-1 truncate">{e.nickname}{e.me && <span className="sr-only"> ({t('portal.rank.you')})</span>}</span>
                    <span className="shrink-0 tabular-nums">{t('portal.rank.hours', { hours: hoursText(e.hours) })}</span>
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}
      </div>
    </PortalPage>
  );
}
