import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Image as ImageIcon, Search } from 'lucide-react';
import { iconsApi } from '@/api/icons.api';
import { useServerStore } from '@/stores/server.store';
import { IconImage } from '@/components/icons/IconImage';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { PageLoader } from '@/components/shared/LoadingSpinner';
import { EmptyState } from '@/components/shared/EmptyState';
import { cn } from '@/lib/utils';
import { sshProblem } from '@/lib/file-errors';
import { errorReason } from '@/lib/ts-errors';

interface IconPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called with the picked icon's ID; the dialog closes itself afterward. */
  onSelect: (iconId: number) => void;
  currentIconId?: number;
  /** Whether wherever opened the picker also lets the user type an icon ID. When the pool
   * cannot be read the error texts suggest typing the ID instead; a place without such a
   * field (the Edit Channel dialog) would be sending people looking for something that is
   * not there. Defaults to true. */
  idEntryAvailable?: boolean;
}

/** Browse the active server's icon pool and pick one. Shares the ['icons', c,
 * s] query key with the Icon Browser page, so switching between them doesn't
 * refetch. Read-only - uploading new icons stays the Icon Browser's job. */
export function IconPickerDialog({ open, onOpenChange, onSelect, currentIconId, idEntryAvailable = true }: IconPickerDialogProps) {
  const { t } = useTranslation();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const [search, setSearch] = useState('');

  const { data: pool, isLoading, error } = useQuery({
    queryKey: ['icons', c, s],
    queryFn: () => iconsApi.list(c!, s!),
    enabled: !!c && !!s && open,
    retry: false,
  });

  const icons = useMemo(() => {
    const all = pool?.icons ?? [];
    const term = search.trim().toLowerCase();
    if (!term) return all;
    return all.filter((icon) => String(icon.iconId).includes(term));
  }, [pool, search]);

  const errorText = () => {
    const ssh = sshProblem(error);
    if (ssh === 'unreachable') return t('pages.files.sshConnectFailed');
    if (ssh === 'missing') return t(idEntryAvailable ? 'components.iconPickerDialog.sshRequired' : 'components.iconPickerDialog.sshRequiredPickOnly');
    return `${t(idEntryAvailable ? 'components.iconPickerDialog.loadFailed' : 'components.iconPickerDialog.loadFailedPickOnly')} ${errorReason(error, t)}`;
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('components.iconPickerDialog.title')}</DialogTitle>
        </DialogHeader>
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('components.iconPickerDialog.searchPlaceholder')}
            className="pl-8 h-9"
            autoFocus
          />
        </div>
        {isLoading ? (
          <div className="flex items-center justify-center h-[320px]">
            <PageLoader />
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center h-[320px] gap-3 px-8">
            <AlertTriangle className="h-8 w-8 text-amber-700 dark:text-amber-400" />
            <p className="text-sm font-medium text-foreground">{t('components.iconPickerDialog.poolUnavailable')}</p>
            <p className="text-xs text-muted-foreground text-center max-w-md">
              {errorText()}
            </p>
          </div>
        ) : icons.length === 0 ? (
          <div className="flex items-center justify-center h-[320px]">
            <EmptyState
              icon={ImageIcon}
              title={search ? t('components.iconPickerDialog.noMatchingIcons') : t('components.iconPickerDialog.noIconsUploaded')}
              description={search ? t('components.iconPickerDialog.noMatchDescription') : t('components.iconPickerDialog.noIconsDescription')}
            />
          </div>
        ) : (
          <ScrollArea className="h-[320px]">
            <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-2 p-1">
              {icons.map((icon) => (
                <button
                  key={icon.iconId}
                  onClick={() => { onSelect(icon.iconId); onOpenChange(false); }}
                  className={cn(
                    'flex flex-col items-center gap-1.5 rounded-lg border p-2.5 transition-colors',
                    icon.iconId === currentIconId
                      ? 'border-primary-text bg-primary/5'
                      : 'border-border hover:border-primary/30 hover:bg-muted/20',
                  )}
                >
                  <div className="flex h-10 w-10 items-center justify-center rounded-md bg-muted/30">
                    <IconImage iconId={icon.iconId} size={26} />
                  </div>
                  <span className="text-[10px] font-mono-data text-foreground truncate max-w-full">#{icon.iconId}</span>
                </button>
              ))}
            </div>
          </ScrollArea>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
