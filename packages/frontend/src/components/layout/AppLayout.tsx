import { Outlet, Navigate } from 'react-router';
import { cn } from '@/lib/utils';
import { Sidebar } from './Sidebar';
import { Header } from './Header';
import { LoungeHeader } from './LoungeHeader';
import { NewVersionBanner } from './RestartNotice';
import { ServerListError } from './ServerSelector';
import { UpdateBanner } from './UpdateBanner';
import { YtCookieBanner } from './YtCookieBanner';
import { useAuthStore } from '@/stores/auth.store';
import { useOwnRoleSync } from '@/hooks/use-auth';
import { useUiPreferencesSync, useWebguiThemeSync, useWebguiBaseThemeSync, useWebguiDesignSync, useDesign } from '@/hooks/use-webgui-theme';
import { Toaster } from 'sonner';
import { BulkResultDialog } from '@/components/shared/BulkResultDialog';
import { BulkUndoDialog } from '@/components/shared/BulkUndo';
import { GlobalSearch, useGlobalSearchShortcut } from './GlobalSearch';

export function AppLayout() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated());
  const lounge = useDesign() === 'lounge';
  useUiPreferencesSync();
  useWebguiThemeSync();
  useWebguiBaseThemeSync();
  useWebguiDesignSync();
  useOwnRoleSync();
  useGlobalSearchShortcut();

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  // Both designs share this tree; only the sidebar and the header swap, so switching the
  // design in Settings keeps the page underneath (and its open tab) mounted.
  return (
    <div className="flex h-screen overflow-hidden">
      {!lounge && <Sidebar />}
      <div className="flex flex-1 flex-col overflow-hidden">
        <NewVersionBanner />
        <UpdateBanner />
        <YtCookieBanner />
        {lounge ? <LoungeHeader /> : <Header />}
        <main className={cn('flex-1 overflow-auto', !lounge && 'grid-bg')}>
          <div className={lounge ? 'mx-auto max-w-[1600px] px-4 py-6 sm:px-6' : 'p-5 fade-in'}>
            <ServerListError />
            <Outlet />
          </div>
        </main>
      </div>
      <BulkResultDialog />
      <BulkUndoDialog />
      <GlobalSearch />
      <Toaster
        position="top-right"
        toastOptions={{
          className: 'bg-popover text-popover-foreground border-border',
        }}
      />
    </div>
  );
}
