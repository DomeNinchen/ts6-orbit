import { Link } from 'react-router';
import { useTranslation } from 'react-i18next';
import { Music } from 'lucide-react';
import type { BotConnectionInfo, MusicBotSummary, VoiceBotStatus } from '@ts6/common';
import { useMusicBotsInScope } from '@/hooks/use-music-bots';
import { useStickyError } from '@/hooks/use-dashboard';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { HeightArea, HeightButton } from '@/components/shared/AreaHeight';
import { cn } from '@/lib/utils';
import { LoadError } from '@/components/shared/LoadingSpinner';
import type { TileProps } from './tile-types';

const BADGE_VARIANT: Record<VoiceBotStatus | BotConnectionInfo['phase'], BadgeProps['variant']> = {
  stopped: 'secondary',
  starting: 'warning',
  connected: 'success',
  playing: 'success',
  paused: 'warning',
  error: 'destructive',
  connecting: 'warning',
  retrying: 'warning',
  failed: 'destructive',
};

/** Leads to the bot's edit dialog. What a bot without a connection is doing about it wins over its status, as on its card. */
function MusicBotRow({ bot: { id, name, status, connection, nowPlaying } }: { bot: MusicBotSummary }) {
  const { t } = useTranslation();
  return (
    <Link to={`/music-bots?edit=${id}`} className="-mx-1 flex items-center justify-between gap-3 rounded-sm px-2 py-2 -outline-offset-2 transition-colors hover:bg-muted/50">
      <span className="flex min-w-0 flex-1 items-center gap-2.5">
        <Music className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className={cn('truncate text-sm', nowPlaying && 'max-w-3/5 shrink-0')}>{name}</span>
        {nowPlaying && <span className="truncate text-xs text-muted-foreground" title={nowPlaying.title}>{nowPlaying.title}</span>}
      </span>
      <Badge variant={BADGE_VARIANT[connection?.phase ?? status]} className="shrink-0 text-[10px]">
        {connection ? t(`pages.musicBots.botPlayerCard.connection.badge.${connection.phase}`) : t(`pages.musicBots.status.${status}`)}
      </Badge>
    </Link>
  );
}

/** The music bots of the selected virtual server. Renders nothing when it has none, like the Bot Flows tile. */
export function MusicBotsTile({ className }: TileProps) {
  const { t } = useTranslation();
  const { bots, loaded, error: loadError } = useMusicBotsInScope();
  const error = useStickyError({ data: loaded || undefined, error: loadError }, 'music-bots');
  if (error) return <Card className={cn('card-hero p-5', className)}><LoadError error={error} /></Card>;
  if (bots.length === 0) return null;
  return (
    <Card className={cn('card-hero', className)}>
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0 pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
          <Music className="h-4 w-4 text-primary" />
          {t('nav.items.musicBots')}
          <span className="font-mono-data text-[11px] text-muted-foreground/70 font-normal">({bots.length})</span>
        </CardTitle>
        <HeightButton settingKey="musicBotsHeight" name={t('nav.items.musicBots')} />
      </CardHeader>
      <CardContent className="pt-0">
        <HeightArea settingKey="musicBotsHeight">
          {bots.map((bot) => <MusicBotRow key={bot.id} bot={bot} />)}
        </HeightArea>
      </CardContent>
    </Card>
  );
}
