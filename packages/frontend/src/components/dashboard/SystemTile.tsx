import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useTranslation } from 'react-i18next';
import { Activity } from 'lucide-react';
import { useSystemStatus } from '@/api/system.api';
import { StateBadge, databaseState, engineState } from '@/components/system/SystemState';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import i18n from '@/lib/i18n';
import { cn, formatBytes } from '@/lib/utils';
import type { TileProps } from './tile-types';

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex items-center justify-between gap-3 text-xs">
    <span className="text-muted-foreground">{label}</span>
    {children}
  </div>
);

/** The System page in short: how the manager itself is doing, whatever server is selected. Admins only. */
export function SystemTile({ className }: TileProps) {
  const { t } = useTranslation();
  const { data, error } = useSystemStatus();
  if (error) return <Card className={cn('card-hero p-5', className)}><LoadError error={error} /></Card>;
  if (!data) return null;
  const { database, flowEngine, sidecar, ssh, process } = data;
  const sessions = ssh.flatMap((row) => [row.flows, row.journal]).filter((s) => !['unused', 'noLogin'].includes(s.state));
  const connected = sessions.filter((s) => s.state === 'connected').length;
  return (
    <Card className={cn('card-hero', className)}>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground">
          <Link to="/system" className="flex w-fit items-center gap-2 rounded-sm transition-colors hover:text-foreground">
            <Activity className="h-4 w-4 text-primary" />
            {t('pages.system.title')}
          </Link>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <Row label={t('pages.system.database')}><StateBadge state={databaseState(database)} /></Row>
        <Row label={t('pages.system.flowEngine')}><StateBadge state={engineState(flowEngine)} /></Row>
        <Row label={t('pages.system.sidecar')}><StateBadge state={sidecar.state} /></Row>
        {sessions.length > 0 && (
          <Row label={t('pages.system.ssh')}>
            <Badge variant={connected === sessions.length ? 'success' : 'warning'} className="shrink-0">
              {t('pages.system.sshConnected', { connected, total: sessions.length })}
            </Badge>
          </Row>
        )}
        <Row label={t('pages.system.process')}>
          <span className="font-mono-data text-right">
            {formatBytes(process.rssBytes)}{process.cpuPercent !== null && ` · ${process.cpuPercent.toLocaleString(i18n.language)} % CPU`}
          </span>
        </Row>
      </CardContent>
    </Card>
  );
}
