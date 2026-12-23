import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';

/** The Online / Offline badge next to a server's name. */
export function ServerStatus({ online }: { online: boolean }) {
  const { t } = useTranslation();
  return (
    <Badge variant={online ? 'success' : 'destructive'} className="shrink-0 gap-1.5">
      <span className="h-1.5 w-1.5 rounded-full bg-current" />
      {t(online ? 'common.online' : 'common.offline')}
    </Badge>
  );
}
