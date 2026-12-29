import { lazy, type ComponentType, type LazyExoticComponent } from 'react';
import { Award, Flag, Hash, LifeBuoy, Music, Tags, TriangleAlert, UserRound, type LucideIcon } from 'lucide-react';
import type { PortalFeatureId } from '@ts6/common';

// The page of every portal function (common PORTAL_FEATURES lists them; TypeScript refuses a function
// without a page here). A function's name and description are the translations portal.features.<id>.

export interface PortalFeatureView {
  /** Below /portal; '' = /portal itself. */
  path: string;
  icon: LucideIcon;
  Page: LazyExoticComponent<ComponentType>;
}

export const PORTAL_FEATURE_VIEWS: Record<PortalFeatureId, PortalFeatureView> = {
  profile: { path: '', icon: UserRound, Page: lazy(() => import('./pages/ProfilePage')) },
  groups: { path: 'groups', icon: Tags, Page: lazy(() => import('./pages/GroupsPage')) },
  rank: { path: 'rank', icon: Award, Page: lazy(() => import('./pages/RankPage')) },
  favorites: { path: 'favorites', icon: Music, Page: lazy(() => import('./pages/FavoritesPage')) },
  channel: { path: 'channel', icon: Hash, Page: lazy(() => import('./pages/ChannelPage')) },
  tickets: { path: 'tickets', icon: LifeBuoy, Page: lazy(() => import('./pages/TicketsPage')) },
  reports: { path: 'reports', icon: Flag, Page: lazy(() => import('./pages/ReportsPage')) },
  warnings: { path: 'warnings', icon: TriangleAlert, Page: lazy(() => import('./pages/WarningsPage')) },
};

export function portalPath(id: PortalFeatureId): string {
  const { path } = PORTAL_FEATURE_VIEWS[id];
  return path ? `/portal/${path}` : '/portal';
}
