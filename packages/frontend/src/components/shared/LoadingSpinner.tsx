import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Loader2 } from 'lucide-react';
import { errorReason } from '@/lib/ts-errors';

export function LoadingSpinner({ className, text }: { className?: string; text?: string }) {
  return (
    <div className={cn('flex flex-col items-center justify-center gap-3 py-12', className)}>
      <Loader2 className="h-8 w-8 animate-spin text-primary" />
      {text && <p className="text-sm text-muted-foreground">{text}</p>}
    </div>
  );
}

/** In place of a list, card or form whose content could not be loaded: an empty one would claim there is nothing. */
export function LoadError({ error }: { error: unknown }) {
  const { t } = useTranslation();
  return <p role="alert" className="text-sm text-destructive">{t('common.loadFailed')} {errorReason(error, t)}</p>;
}

export function PageLoader() {
  const { t } = useTranslation();
  return (
    <div className="flex h-[60vh] items-center justify-center">
      <div className="flex flex-col items-center gap-4">
        <div className="relative">
          <div className="h-12 w-12 rounded-full border-2 border-primary/20" />
          <div className="absolute inset-0 h-12 w-12 animate-spin rounded-full border-2 border-transparent border-t-primary" />
        </div>
        <p className="text-sm text-muted-foreground font-mono-data uppercase">{t('common.loading')}</p>
      </div>
    </div>
  );
}
