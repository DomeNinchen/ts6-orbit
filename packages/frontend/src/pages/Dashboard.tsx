import { useDashboard, useStickyError } from '@/hooks/use-dashboard';
import { useAllServers, useSelectedServer, useVirtualServers } from '@/hooks/use-servers';
import { useUserSettings, useSaveUserSetting } from '@/hooks/use-user-settings';
import { useServerStore } from '@/stores/server.store';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { EmptyState } from '@/components/shared/EmptyState';
import { WidgetManagerModal } from '@/components/widget/WidgetManagerModal';
import { LOUNGE_LEAD_TILES, TILE_WIDTH_CLASS, defaultLayout, isDefaultLayout, resolveLayout, tileDef, tilesFor } from '@/components/dashboard/tile-registry';
import { TileLayoutEditor } from '@/components/dashboard/TileLayoutEditor';
import { ServerStatus } from '@/components/dashboard/ServerStatus';
import { ServersOverview } from '@/components/dashboard/ServersOverview';
import { isServerOffline } from '@/lib/server-status';
import { Wifi, Server, LayoutGrid, Lock, SlidersHorizontal, RotateCcw, UserMinus } from 'lucide-react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { OnlineCountFilterEditor } from '@/components/dashboard/OnlineCountFilterEditor';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { toast } from 'sonner';
import type { DashboardTileSetting } from '@ts6/common';
import { useDesign } from '@/hooks/use-webgui-theme';
import { cn } from '@/lib/utils';
import { errorReason } from '@/lib/ts-errors';

/** How long the server has been up, in its largest whole unit, as a phrase. */
function uptimePhrase(t: TFunction, seconds: number) {
  const days = Math.floor(seconds / 86400);
  if (days > 0) return t('pages.dashboard.lead.upDays', { count: days });
  const hours = Math.floor(seconds / 3600);
  if (hours > 0) return t('pages.dashboard.lead.upHours', { count: hours });
  return t('pages.dashboard.lead.upMinutes', { count: Math.max(1, Math.floor(seconds / 60)) });
}

/**
 * The Lounge dashboard's opening sentence: who is here (the same filtered number as the Online
 * Users tile), how long the server has been up, channels and ping - in words instead of tiles.
 */
function Lead({ people, uptime, channelCount, ping }: { people: number; uptime: number; channelCount: number; ping: number }) {
  const { t } = useTranslation();

  return (
    <p className="mt-6 max-w-[30ch] font-display text-3xl font-medium leading-snug sm:text-[2.6rem]">
      {people ? t('pages.dashboard.lead.peopleHere', { count: people }) : t('pages.dashboard.lead.nobodyHere')}.{' '}
      {uptimePhrase(t, uptime)},{' '}
      {ping < 0
        ? t('pages.dashboard.lead.channelsNoPing', { count: channelCount })
        : t('pages.dashboard.lead.channelsPing', { count: channelCount, ping })}
    </p>
  );
}

/** The page title with the server's status next to it; `online` null leaves the status out when it is not known. */
function ServerTitle({ name, online }: { name: string; online: boolean | null }) {
  const lounge = useDesign() === 'lounge';
  return (
    <div className={cn('flex min-w-0 flex-wrap items-center', lounge ? 'gap-4' : 'gap-2')}>
      <h1 data-hero className={cn('min-w-0 break-words', lounge ? 'font-display text-5xl font-bold leading-[0.95] tracking-tight sm:text-7xl' : 'text-xl font-semibold')}>{name}</h1>
      {online !== null && <ServerStatus online={online} />}
    </div>
  );
}

export default function Dashboard() {
  const { t } = useTranslation();
  const all = useAllServers();
  const mayWidgets = useAuthStore((s) => s.can('widgets.manage'));
  const [showWidgets, setShowWidgets] = useState(false);
  const widgetsButton = mayWidgets && (
    <Button size="sm" variant="outline" onClick={() => setShowWidgets(true)}>
      <LayoutGrid className="h-3.5 w-3.5 mr-1.5" /> {t('pages.dashboard.widgets')}
    </Button>
  );
  return (
    <>
      {all ? (
        <div className="space-y-5 lounge:space-y-8">
          <div className="flex flex-wrap items-center justify-between gap-3 lounge:items-start lounge:gap-x-6 lounge:gap-y-4">
            <ServerTitle name={t('components.serverSelector.allServers')} online={null} />
            {widgetsButton}
          </div>
          <ServersOverview />
        </div>
      ) : <ServerDashboard widgetsButton={widgetsButton} />}
      {/* The dialog loads the widget list the moment it mounts, which needs widgets.manage - like the button that opens it.
          It sits above both views so it stays open when its hint switches to all servers. */}
      {mayWidgets && <WidgetManagerModal open={showWidgets} onOpenChange={setShowWidgets} />}
    </>
  );
}

function ServerDashboard({ widgetsButton }: { widgetsButton: ReactNode }) {
  const { t } = useTranslation();
  const lounge = useDesign() === 'lounge';
  const { selectedConfigId, selectedSid } = useServerStore();
  const dashboard = useDashboard();
  const { data } = dashboard;
  // ServerSelector fetches this same query (same key, shared cache) and picks the virtual server from it.
  // While it fails there is no selectedSid, so its error is what tells "no access" and "server offline"
  // from a viewer who has not picked a server yet.
  const virtualServers = useVirtualServers({ untilLoaded: true });
  const { server } = useSelectedServer();
  const dashboardError = useStickyError(dashboard, `${selectedConfigId}:${selectedSid}`);
  const virtualServersError = useStickyError(virtualServers, `${selectedConfigId}`);
  const error = selectedSid ? dashboardError : virtualServersError;
  const isAdmin = useAuthStore((s) => s.isAdmin());
  const [showOnlineFilter, setShowOnlineFilter] = useState(false);

  // The user's own tile layout. If it cannot be loaded the default is shown - the dashboard itself still works.
  const { data: settings, isFetched: settingsFetched, error: settingsError } = useUserSettings();
  const saveLayout = useSaveUserSetting('dashboardLayout');
  const can = useAuthStore((s) => s.can);
  const defaults = tilesFor(defaultLayout(lounge), can, isAdmin);
  const layout = tilesFor(resolveLayout(settings?.dashboardLayout, defaultLayout(lounge)), can, isAdmin);
  /** The layout being edited; null outside the customise mode. */
  const [draft, setDraft] = useState<DashboardTileSetting[] | null>(null);

  const saveDraft = () => {
    if (!draft) return;
    saveLayout.mutate(isDefaultLayout(draft, defaults) ? null : { tiles: draft }, {
      onSuccess: () => {
        setDraft(null);
        toast.success(t('pages.dashboard.tiles.saved'));
      },
      onError: (err) => toast.error(t('pages.dashboard.tiles.saveFailed'), { description: errorReason(err, t) }),
    });
  };

  if (!selectedConfigId || (!selectedSid && !error && !virtualServers.isLoading)) {
    return (
      <EmptyState
        icon={Server}
        title={t('pages.noServerSelected')}
        description={t('pages.dashboard.noServerDescription')}
      />
    );
  }

  if ((error as { response?: { status?: number } } | null)?.response?.status === 403) {
    return (
      <EmptyState
        icon={Lock}
        title={t('pages.dashboard.noAccessTitle')}
        description={t('pages.dashboard.noAccessDescription')}
      />
    );
  }

  if (error || data?.running === false) {
    // The last known name: from the figures, from the server list, or at least the connection's own.
    const listed = Array.isArray(virtualServers.data) ? virtualServers.data.find((v: any) => Number(v.virtualserver_id) === Number(selectedSid)) : undefined;
    return (
      <div className="space-y-5 lounge:space-y-8">
        <ServerTitle name={data?.serverName ?? listed?.virtualserver_name ?? server?.name ?? ''} online={!error || isServerOffline(error) ? false : null} />
        <EmptyState
          icon={Wifi}
          title={t(error ? 'pages.dashboard.connectionFailedTitle' : 'pages.dashboard.stoppedTitle')}
          description={t(error ? 'pages.dashboard.connectionFailedDescription' : 'pages.dashboard.stoppedDescription')}
        >
          {!!error && <LoadError error={error} />}
        </EmptyState>
      </div>
    );
  }

  if (!data || !selectedSid || !settingsFetched) return <PageLoader />;

  return (
    <div className="space-y-5 lounge:space-y-8">
      {/* Header */}
      <div className={cn('flex flex-wrap justify-between gap-3', lounge ? 'items-start gap-x-6 gap-y-4' : 'items-center')}>
        {lounge ? (
          <div className="min-w-0">
            <ServerTitle name={data.serverName} online />
            <Lead people={data.onlineUsers} uptime={data.uptime}channelCount={data.channelCount} ping={data.ping} />
            <p className="mt-5 text-sm text-muted-foreground">TeamSpeak {data.version}, {data.platform}</p>
          </div>
        ) : (
          <div>
            <ServerTitle name={data.serverName} online />
            <p className="mt-1 text-xs text-muted-foreground font-mono-data">{data.version} / {data.platform}</p>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          {draft ? (
            <>
              <Button size="sm" variant="ghost" onClick={() => setDraft(defaults)} disabled={saveLayout.isPending}>
                <RotateCcw className="h-3.5 w-3.5 mr-1.5" /> {t('common.reset')}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setDraft(null)} disabled={saveLayout.isPending}>
                {t('common.cancel')}
              </Button>
              <Button size="sm" onClick={saveDraft} disabled={saveLayout.isPending}>
                {saveLayout.isPending ? t('common.saving') : t('common.save')}
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" variant="outline" onClick={() => setDraft(layout)} disabled={!settings}>
                <SlidersHorizontal className="h-3.5 w-3.5 mr-1.5" /> {t('pages.dashboard.tiles.customise')}
              </Button>
              {isAdmin && (
                <Button size="sm" variant="outline" onClick={() => setShowOnlineFilter(true)}>
                  <UserMinus className="h-3.5 w-3.5 mr-1.5" /> {t('pages.dashboard.onlineCount')}
                </Button>
              )}
              {widgetsButton}
            </>
          )}
          {!lounge && (
            <div className="text-right">
              <p className="text-[10px] text-muted-foreground font-mono-data uppercase tracking-widest">{t('pages.dashboard.liveMonitoring')}</p>
              <div className="flex items-center gap-1 justify-end mt-0.5">
                <div className="h-1.5 w-1.5 rounded-full bg-emerald-700 dark:bg-emerald-400 pulse-dot" />
                <span className="text-[10px] text-emerald-800 dark:text-emerald-400 font-mono-data">{t('common.active').toUpperCase()}</span>
              </div>
            </div>
          )}
        </div>
      </div>

      {settingsError && !settings && <LoadError error={settingsError} />}

      {draft ? (
        <>
          <p className="text-sm text-muted-foreground">{t('pages.dashboard.tiles.editHint')}</p>
          <TileLayoutEditor layout={draft} onChange={setDraft} />
        </>
      ) : (
        /* The tiles. Each loads its own data and renders nothing when it has nothing to show.
           Lounge leaves out the four single-number tiles - its lead sentence says what they say. */
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 lounge:gap-x-10 lounge:gap-y-8 lounge:pt-4">
          {layout.filter((tile) => !tile.hidden && !(lounge && LOUNGE_LEAD_TILES.has(tile.id))).map(({ id, width }) => {
            const Tile = tileDef(id)?.component;
            return Tile && <Tile key={id} className={TILE_WIDTH_CLASS[width]} />;
          })}
        </div>
      )}

      {isAdmin && (
        <Dialog open={showOnlineFilter} onOpenChange={setShowOnlineFilter}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle>{t('pages.dashboard.onlineCount')}</DialogTitle>
            </DialogHeader>
            {/* Mounted only while open: it loads an admin-only route. */}
            {showOnlineFilter && <OnlineCountFilterEditor configId={selectedConfigId} sid={selectedSid} scope="dashboard" />}
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
