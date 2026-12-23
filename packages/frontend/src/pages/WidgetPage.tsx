import { useEffect } from 'react';
import { useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import axios from 'axios';
import type { WidgetData } from '@ts6/common';
import { WidgetRenderer } from '@/components/widget/WidgetRenderer';
import { PublicServerPage } from '@/components/widget/PublicServerPage';

/** /widget/:token (embed widget or public page) and /s/:path (public page by its readable path, #555). */
export default function WidgetPage() {
  const { t } = useTranslation();
  const { token, path } = useParams<{ token?: string; path?: string }>();
  const apiBase = token ? `/api/widget/${encodeURIComponent(token)}` : `/api/widget/s/${encodeURIComponent(path ?? '')}`;

  useEffect(() => {
    document.title = t('pages.widgetPage.title');
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex';
    document.head.appendChild(meta);
    return () => { document.head.removeChild(meta); };
  }, []);

  const { data, isLoading, error } = useQuery<WidgetData>({
    queryKey: ['widget', apiBase],
    queryFn: () => axios.get(`${apiBase}/data`).then((r) => r.data),
    enabled: !!(token || path),
    // The page follows the server's 45 s cache; the small widget keeps its 30 s.
    refetchInterval: (query) => (query.state.data?.displayMode === 'page' ? 45_000 : 30_000),
    retry: 3,
  });

  useEffect(() => {
    if (data?.displayMode === 'page') document.title = data.serverName;
  }, [data?.displayMode, data?.serverName]);

  if (isLoading) {
    return (
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        height: '100vh', background: '#0f1117', color: '#8b949e',
        fontFamily: "'Segoe UI', sans-serif", fontSize: '13px',
      }}>
        {t('common.loading')}
      </div>
    );
  }

  if (error || !data) {
    return (
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        height: '100vh', background: '#0f1117', color: '#8b949e',
        fontFamily: "'Segoe UI', sans-serif", fontSize: '13px',
      }}>
        {t('pages.widgetPage.notAvailable')}
      </div>
    );
  }

  return data.displayMode === 'page' ? <PublicServerPage data={data} apiBase={apiBase} /> : <WidgetRenderer data={data} apiBase={apiBase} />;
}
