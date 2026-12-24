import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';

/** The dot in front of a client's name: online or offline. Offline is a ring in the light themes, where the two colours are equally dark. */
export function OnlineDot({ online }: { online: boolean }) {
  const { t } = useTranslation();
  return (
    <span
      className={cn('inline-block h-1.5 w-1.5 rounded-full shrink-0', online ? 'bg-emerald-700 dark:bg-emerald-500' : 'border border-zinc-500 dark:border-0 dark:bg-zinc-500')}
      title={online ? t('common.online') : t('common.offline')}
    />
  );
}
