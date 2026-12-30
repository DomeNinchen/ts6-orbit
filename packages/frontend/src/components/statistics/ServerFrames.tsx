import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Server } from 'lucide-react';
import type { OverviewPanel } from '@/hooks/use-dashboard';
import { useServers } from '@/hooks/use-servers';
import { ServerHeading } from '@/components/dashboard/ServersOverview';
import { EmptyState } from '@/components/shared/EmptyState';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { Card, CardContent } from '@/components/ui/card';

/** The statistics page with all servers and the system page: a frame with the server's name around what they show for each. `to` is where the name leads. */
export function ServerFrames<T extends OverviewPanel>({ servers, to, children }: { servers: T[] | undefined; to?: string; children: (server: T) => ReactNode }) {
  const { t } = useTranslation();
  const { data: connections, error } = useServers();
  if (!servers) return <PageLoader />;
  // Without the connection list the overview hands over an empty one.
  if (error && !connections) return <LoadError error={error} />;
  if (servers.length === 0) return <EmptyState icon={Server} title={t('pages.serverStats.noConnectionSelected')} />;
  return (
    <div className="space-y-5 lounge:space-y-12">
      {servers.map((server) => (
        <Card key={`${server.configId}:${server.sid}`}>
          <CardContent className="space-y-4 p-4 sm:p-5 lounge:px-0 lounge:pb-0 lounge:pt-4">
            <ServerHeading server={server} to={to} />
            {children(server)}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
