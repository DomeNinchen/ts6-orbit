import type { LucideIcon } from 'lucide-react';
import { Circle, Clock, MicOff, Moon, VolumeX } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { OnlineGroupMember } from '@ts6/common';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

type ClientStatus = Pick<OnlineGroupMember, 'away' | 'awayMessage' | 'inputMuted' | 'outputMuted' | 'idleMs'>;

/** Away already says more than idle, so an away client is never idle as well. */
export const isIdle = (client: ClientStatus, idleAfterMs: number) => !client.away && client.idleMs >= idleAfterMs;

export function StatusIcon({ icon: Icon, label, className, small }: { icon: LucideIcon; label: string; className?: string; small?: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span role="img" aria-label={label} className="inline-flex shrink-0">
          <Icon className={cn(small ? 'h-3 w-3' : 'h-3.5 w-3.5', className)} />
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/** Away, idle or active: the symbol in front of a client's name. */
export function PresenceIcon({ client, idleAfterMs }: { client: ClientStatus; idleAfterMs: number }) {
  const { t } = useTranslation();
  if (client.away) {
    const label = client.awayMessage ? t('pages.channels.status.awayWith', { message: client.awayMessage }) : t('pages.channels.status.away');
    return <StatusIcon icon={Moon} label={label} className="text-amber-700 dark:text-amber-500" />;
  }
  if (isIdle(client, idleAfterMs)) {
    return <StatusIcon icon={Clock} label={t('pages.channels.status.idle', { count: Math.floor(client.idleMs / 60000) })} className="text-muted-foreground/70" />;
  }
  return <StatusIcon icon={Circle} label={t('pages.channels.status.active')} className="text-emerald-700 dark:text-emerald-500 fill-emerald-500/30" />;
}

/** Muted speakers silence the microphone too, so that one icon says both. */
export function MuteIcon({ client }: { client: ClientStatus }) {
  const { t } = useTranslation();
  if (client.outputMuted) return <StatusIcon small icon={VolumeX} label={t('pages.channels.status.outputMuted')} className="text-red-700 dark:text-red-400" />;
  if (client.inputMuted) return <StatusIcon small icon={MicOff} label={t('pages.channels.status.inputMuted')} className="text-red-700 dark:text-red-400" />;
  return null;
}
