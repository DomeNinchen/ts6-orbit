import { Fragment, lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '@/lib/query-client';
import { AppLayout } from '@/components/layout/AppLayout';
import { PageLoader } from '@/components/shared/LoadingSpinner';
import { PrivacyNotice } from '@/components/layout/PrivacyNotice';
import { RestartNotice } from '@/components/layout/RestartNotice';
import { useAuthStore } from '@/stores/auth.store';
import { useLanguageSync } from '@/hooks/use-language';
import { useAllServers, useSelectedServer } from '@/hooks/use-servers';
import { useServerStore } from '@/stores/server.store';
import type { UserPermission } from '@ts6/common';

function AdminRoute({ children }: { children: React.ReactNode }) {
  const isAdmin = useAuthStore((s) => s.isAdmin());
  if (!isAdmin) return <Navigate to="/dashboard" replace />;
  return <>{children}</>;
}

/** Same idea as AdminRoute, for a page a role may open when it holds the permission (the backend checks every request anyway). */
function PermissionRoute({ permission, children }: { permission: UserPermission; children: React.ReactNode }) {
  const allowed = useAuthStore((s) => s.can(permission));
  if (!allowed) return <Navigate to="/dashboard" replace />;
  return <>{children}</>;
}

/**
 * A page that reads or changes the server through WebQuery. On a connection
 * without an API key (only the music bots work on it) there is nothing for it
 * to show - the sidebar already hides it - so a bookmark or the start page
 * sends the visitor to where there is something: the music bots, or the settings.
 *
 * Another server starts the page afresh: what was ticked, typed or still running on the old page belongs to
 * the old server and would otherwise act on whatever has the same number on the new one. `freshPer` is for the
 * pages that must not lose everything then: those of a whole connection, and those that see to the switch themselves.
 */
function WebQueryRoute({ freshPer = 'server', children }: { freshPer?: 'server' | 'connection' | 'never'; children: React.ReactNode }) {
  const { hasWebQuery, loaded } = useSelectedServer();
  const { selectedConfigId, selectedSid } = useServerStore();
  const all = useAllServers();
  const canManageMusicBots = useAuthStore((s) => s.canManageMusicBots());
  // The page would ask WebQuery the moment it mounts; whether it may is not known until the server list is here.
  if (!loaded) return <PageLoader />;
  if (!hasWebQuery && !all) return <Navigate to={canManageMusicBots ? '/music-bots' : '/settings'} replace />;
  const key = { server: `${selectedConfigId}:${selectedSid}`, connection: `${selectedConfigId}`, never: '' }[freshPer];
  return <Fragment key={key}>{children}</Fragment>;
}

// Lazy-loaded pages
const Login = lazy(() => import('@/pages/Login'));
const Dashboard = lazy(() => import('@/pages/Dashboard'));
const VirtualServers = lazy(() => import('@/pages/VirtualServers'));
const ServerStats = lazy(() => import('@/pages/ServerStats'));
const Channels = lazy(() => import('@/pages/Channels'));
const Clients = lazy(() => import('@/pages/Clients'));
const ClientDatabase = lazy(() => import('@/pages/ClientDatabase'));
const ConnectionJournal = lazy(() => import('@/pages/ConnectionJournal'));
const ChangeLog = lazy(() => import('@/pages/ChangeLog'));
const Backups = lazy(() => import('@/pages/Backups'));
const System = lazy(() => import('@/pages/System'));
const ServerGroups = lazy(() => import('@/pages/ServerGroups'));
const ChannelGroups = lazy(() => import('@/pages/ChannelGroups'));
const Permissions = lazy(() => import('@/pages/Permissions'));
const Bans = lazy(() => import('@/pages/Bans'));
const Moderation = lazy(() => import('@/pages/Moderation'));
const Tickets = lazy(() => import('@/pages/Tickets'));
const Tokens = lazy(() => import('@/pages/Tokens'));
const Files = lazy(() => import('@/pages/Files'));
const Icons = lazy(() => import('@/pages/Icons'));
const Support = lazy(() => import('@/pages/Support'));
const RaidProtection = lazy(() => import('@/pages/RaidProtection'));
const RankSystem = lazy(() => import('@/pages/RankSystem'));
const PortalSettings = lazy(() => import('@/pages/PortalSettings'));
const Messages = lazy(() => import('@/pages/Messages'));
const ServerLogs = lazy(() => import('@/pages/ServerLogs'));
const Console = lazy(() => import('@/pages/Console'));
const Instance = lazy(() => import('@/pages/Instance'));
const Miscellaneous = lazy(() => import('@/pages/Miscellaneous'));
const SnapshotCompare = lazy(() => import('@/pages/SnapshotCompare'));
const ServerMigration = lazy(() => import('@/pages/ServerMigration'));
const Templates = lazy(() => import('@/pages/Templates'));
const ServerTemplates = lazy(() => import('@/pages/ServerTemplates'));
const AdvancedServerSettings = lazy(() => import('@/pages/AdvancedServerSettings'));
const BotList = lazy(() => import('@/pages/BotList'));
const FlowApprovals = lazy(() => import('@/pages/FlowApprovals'));
const BotEditor = lazy(() => import('@/pages/BotEditor'));
const MusicBots = lazy(() => import('@/pages/MusicBots'));
const MusicRequests = lazy(() => import('@/pages/MusicRequests'));
const Settings = lazy(() => import('@/pages/Settings'));
const NotFound = lazy(() => import('@/pages/NotFound'));
const WidgetPage = lazy(() => import('@/pages/WidgetPage'));
const SetupPage = lazy(() => import('@/pages/SetupPage'));
const AuthCallback = lazy(() => import('@/pages/AuthCallback'));

export function App() {
  useLanguageSync();

  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Suspense fallback={<PageLoader />}>
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route path="/setup" element={<SetupPage />} />
            <Route path="/auth/callback" element={<AuthCallback />} />
            <Route path="/widget/:token" element={<WidgetPage />} />
            <Route path="/s/:path" element={<WidgetPage />} />

            <Route element={<AppLayout />}>
              <Route path="/" element={<Navigate to="/dashboard" replace />} />
              <Route path="/dashboard" element={<WebQueryRoute><Dashboard /></WebQueryRoute>} />
              <Route path="/servers" element={<AdminRoute><WebQueryRoute freshPer="never"><VirtualServers /></WebQueryRoute></AdminRoute>} />
              <Route path="/server-stats" element={<AdminRoute><WebQueryRoute freshPer="never"><ServerStats /></WebQueryRoute></AdminRoute>} />
              <Route path="/channels" element={<WebQueryRoute><Channels /></WebQueryRoute>} />
              <Route path="/clients" element={<WebQueryRoute><Clients /></WebQueryRoute>} />
              <Route path="/support" element={<PermissionRoute permission="server.view"><WebQueryRoute><Support /></WebQueryRoute></PermissionRoute>} />
              <Route path="/raid-protection" element={<PermissionRoute permission="clients.kick"><WebQueryRoute><RaidProtection /></WebQueryRoute></PermissionRoute>} />
              <Route path="/rank-system" element={<PermissionRoute permission="ranks.manage"><WebQueryRoute><RankSystem /></WebQueryRoute></PermissionRoute>} />
              <Route path="/portal-settings" element={<AdminRoute><WebQueryRoute><PortalSettings /></WebQueryRoute></AdminRoute>} />
              <Route path="/client-database" element={<PermissionRoute permission="clients.database"><WebQueryRoute><ClientDatabase /></WebQueryRoute></PermissionRoute>} />
              <Route path="/server-groups" element={<PermissionRoute permission="groups.edit"><WebQueryRoute><ServerGroups /></WebQueryRoute></PermissionRoute>} />
              <Route path="/channel-groups" element={<PermissionRoute permission="groups.edit"><WebQueryRoute><ChannelGroups /></WebQueryRoute></PermissionRoute>} />
              <Route path="/permissions" element={<PermissionRoute permission="permissions.edit"><WebQueryRoute><Permissions /></WebQueryRoute></PermissionRoute>} />
              <Route path="/bans" element={<PermissionRoute permission="bans.view"><WebQueryRoute><Bans /></WebQueryRoute></PermissionRoute>} />
              <Route path="/moderation" element={<PermissionRoute permission="moderation.view"><WebQueryRoute freshPer="never"><Moderation /></WebQueryRoute></PermissionRoute>} />
              <Route path="/tickets" element={<PermissionRoute permission="tickets.manage"><WebQueryRoute freshPer="never"><Tickets /></WebQueryRoute></PermissionRoute>} />
              <Route path="/tokens" element={<PermissionRoute permission="tokens.manage"><WebQueryRoute><Tokens /></WebQueryRoute></PermissionRoute>} />
              <Route path="/connection-journal" element={<AdminRoute><ConnectionJournal /></AdminRoute>} />
              <Route path="/change-log" element={<AdminRoute><ChangeLog /></AdminRoute>} />
              <Route path="/backups" element={<AdminRoute><Backups /></AdminRoute>} />
              <Route path="/system" element={<AdminRoute><System /></AdminRoute>} />
              <Route path="/files" element={<PermissionRoute permission="files.manage"><WebQueryRoute><Files /></WebQueryRoute></PermissionRoute>} />
              <Route path="/icons" element={<WebQueryRoute><Icons /></WebQueryRoute>} />
              {/* The complaints are cases of the moderation now; old bookmarks still lead there. */}
              <Route path="/complaints" element={<Navigate to="/moderation" replace />} />
              <Route path="/messages" element={<PermissionRoute permission="messages.manage"><WebQueryRoute><Messages /></WebQueryRoute></PermissionRoute>} />
              <Route path="/logs" element={<AdminRoute><WebQueryRoute><ServerLogs /></WebQueryRoute></AdminRoute>} />
              <Route path="/console" element={<AdminRoute><WebQueryRoute freshPer="connection"><Console /></WebQueryRoute></AdminRoute>} />
              <Route path="/instance" element={<AdminRoute><WebQueryRoute freshPer="connection"><Instance /></WebQueryRoute></AdminRoute>} />
              <Route path="/miscellaneous" element={<AdminRoute><WebQueryRoute><Miscellaneous /></WebQueryRoute></AdminRoute>} />
              <Route path="/snapshot-compare" element={<AdminRoute><WebQueryRoute><SnapshotCompare /></WebQueryRoute></AdminRoute>} />
              <Route path="/server-migration" element={<AdminRoute><WebQueryRoute><ServerMigration /></WebQueryRoute></AdminRoute>} />
              {/* Sends away whoever may see none of its tabs. */}
              <Route path="/templates" element={<Templates />} />
              <Route path="/server-templates" element={<AdminRoute><WebQueryRoute><ServerTemplates /></WebQueryRoute></AdminRoute>} />
              <Route path="/advanced-settings" element={<PermissionRoute permission="vserver.edit"><WebQueryRoute><AdvancedServerSettings /></WebQueryRoute></PermissionRoute>} />
              <Route path="/music-requests" element={<AdminRoute><MusicRequests /></AdminRoute>} />
              <Route path="/bots" element={<PermissionRoute permission="bots.manage"><BotList /></PermissionRoute>} />
              <Route path="/bots/approvals" element={<PermissionRoute permission="bots.approve"><FlowApprovals /></PermissionRoute>} />
              <Route path="/bots/:botId" element={<PermissionRoute permission="bots.manage"><BotEditor /></PermissionRoute>} />
              <Route path="/music-bots" element={<PermissionRoute permission="music.manage"><MusicBots /></PermissionRoute>} />
              <Route path="/settings" element={<Settings />} />
              <Route path="*" element={<NotFound />} />
            </Route>
          </Routes>
        </Suspense>
        <PrivacyNotice />
        <RestartNotice />
      </BrowserRouter>
    </QueryClientProvider>
  );
}
