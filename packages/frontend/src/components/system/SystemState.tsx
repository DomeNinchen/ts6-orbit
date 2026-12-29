import { useTranslation } from 'react-i18next';
import type { SshSessionState, SystemStatus } from '@ts6/common';
import { Badge, type BadgeProps } from '@/components/ui/badge';

type State = SshSessionState | 'reachable' | 'unreachable' | 'running' | 'stopped' | 'off' | 'disabled';

const VARIANT: Record<State, BadgeProps['variant']> = {
  reachable: 'success',
  unreachable: 'destructive',
  running: 'success',
  stopped: 'destructive',
  off: 'destructive',
  disabled: 'secondary',
  connected: 'success',
  reconnecting: 'warning',
  refused: 'destructive',
  noLogin: 'secondary',
  unused: 'secondary',
};

export function StateBadge({ state }: { state: State }) {
  const { t } = useTranslation();
  return <Badge variant={VARIANT[state]} className="shrink-0">{t(`pages.system.state.${state}`)}</Badge>;
}

export const databaseState = (d: SystemStatus['database']): State => (d.reachable ? 'reachable' : 'unreachable');
export const engineState = (e: SystemStatus['flowEngine']): State => (e.running ? 'running' : 'stopped');
