import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MoveVertical } from 'lucide-react';
import { toast } from 'sonner';
import { AREA_HEIGHT_MAX, AREA_HEIGHT_MIN, type AreaHeight, type AreaHeightKey } from '@ts6/common';
import { useSaveUserSetting, useUserSettings } from '@/hooks/use-user-settings';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { errorReason } from '@/lib/ts-errors';

const PRESETS = [300, 450, 600, 800];
const DEFAULTS: Record<AreaHeightKey, AreaHeight> = {
  channelTreeHeight: 600,
  onlineGroupsHeight: 'auto',
  botFlowsHeight: 'auto',
  musicBotsHeight: 'auto',
  supportQueueHeight: 'auto',
  filesHeight: 500,
  iconsHeight: 520,
  permissionsHeight: 500,
  serverGroupsHeight: 500,
};
/** What stays free under a filling area: the bottom padding of its card and of the page (Lounge has the larger ones). */
const BELOW = 48;

function useAreaHeight(settingKey: AreaHeightKey): AreaHeight {
  return useUserSettings().data?.[settingKey] ?? DEFAULTS[settingKey];
}

/**
 * The scrollable content of a card, in the height the user picked for it. "fill" reaches from where the
 * area starts to the bottom of the window; where less than the minimum is left there, the whole card is
 * as tall as the visible page instead, so scrolling to it fills the window.
 *
 * `flush` is for a card without side padding (`p-0`). A message in place of the content fills the area with
 * `min-h-(--area-height)`.
 */
export function HeightArea({ settingKey, className, flush, children }: { settingKey: AreaHeightKey; className?: string; flush?: boolean; children: ReactNode }) {
  const height = useAreaHeight(settingKey);
  const ref = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(AREA_HEIGHT_MIN);

  useLayoutEffect(() => {
    const area = ref.current;
    const main = area?.closest('main');
    const page = main?.firstElementChild;
    const card = area?.closest('.card-hero');
    const header = card?.firstElementChild;
    if (height !== 'fill' || !area || !main || !page || !card || !header) return;
    const measure = () => {
      const top = area.getBoundingClientRect().top;
      // Against the page, not the window: neither scrolling nor the page's fade-in may change the result.
      const left = main.clientHeight - (top - page.getBoundingClientRect().top) - BELOW;
      const whole = main.clientHeight - (top - card.getBoundingClientRect().top) - BELOW;
      setRoom(Math.floor(left >= AREA_HEIGHT_MIN ? left : Math.max(AREA_HEIGHT_MIN, whole)));
    };
    measure();
    // The window (or a banner above the page), and anything on the page that moves the area. The card's header on
    // its own: next to a card that keeps the row's height, it changes without the page changing.
    const observer = new ResizeObserver(measure);
    observer.observe(main);
    observer.observe(page);
    observer.observe(header);
    return () => observer.disconnect();
  }, [height]);

  const px = height === 'fill' ? room : height;
  const shown = px === 'auto' ? px : `${px}px`;
  return (
    // Reaches into the card's side padding, so the scrollbar does not cover the content.
    <ScrollArea ref={ref} className={flush ? undefined : '-mx-3'} style={{ height: shown, '--area-height': shown } as CSSProperties}>
      <div className={cn(!flush && 'px-3', className)}>{children}</div>
    </ScrollArea>
  );
}

/** Picks the height of a HeightArea; saved to the user's account right away. */
export function HeightSelect({ settingKey }: { settingKey: AreaHeightKey }) {
  const { t } = useTranslation();
  const height = useAreaHeight(settingKey);
  const save = useSaveUserSetting(settingKey);
  const [customPicked, setCustomPicked] = useState(false);
  const own = DEFAULTS[settingKey];
  const presets = typeof own === 'number' ? [...new Set([...PRESETS, own])].sort((a, b) => a - b) : PRESETS;
  const custom = customPicked || (typeof height === 'number' && !presets.includes(height));

  const store = (next: AreaHeight) => {
    if (next !== height) save.mutate(next, { onError: (err) => toast.error(t('components.areaHeight.saveFailed'), { description: errorReason(err, t) }) });
  };
  const pick = (value: string) => {
    setCustomPicked(value === 'custom');
    if (value !== 'custom') store(value === 'auto' || value === 'fill' ? value : Number(value));
  };

  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      {t('components.areaHeight.label')}
      <Select value={custom ? 'custom' : String(height)} onValueChange={pick}>
        <SelectTrigger className="h-7 w-32 text-xs" aria-label={t('components.areaHeight.label')}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="auto">{t('components.areaHeight.auto')}</SelectItem>
          <SelectItem value="fill">{t('components.areaHeight.fill')}</SelectItem>
          {presets.map((px) => <SelectItem key={px} value={String(px)}>{px} px</SelectItem>)}
          <SelectItem value="custom">{t('components.areaHeight.custom')}</SelectItem>
        </SelectContent>
      </Select>
      {custom && (
        <Input
          key={height}
          type="number"
          min={AREA_HEIGHT_MIN}
          max={AREA_HEIGHT_MAX}
          defaultValue={typeof height === 'number' ? height : 600}
          className="h-7 w-20 text-xs"
          aria-label={t('components.areaHeight.pixels', { min: AREA_HEIGHT_MIN, max: AREA_HEIGHT_MAX })}
          title={t('components.areaHeight.pixels', { min: AREA_HEIGHT_MIN, max: AREA_HEIGHT_MAX })}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
          onBlur={(e) => {
            const px = Math.min(AREA_HEIGHT_MAX, Math.max(AREA_HEIGHT_MIN, Math.trunc(Number(e.target.value)) || 600));
            e.target.value = String(px);
            store(px);
          }}
        />
      )}
    </div>
  );
}

/** HeightSelect behind an icon button, for the header of a dashboard tile (which it does not make taller). */
export function HeightButton({ settingKey, name }: { settingKey: AreaHeightKey; name: string }) {
  const { t } = useTranslation();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" className="-my-1 h-7 w-7 shrink-0" aria-label={t('components.areaHeight.button', { name })}>
          <MoveVertical className="h-4 w-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={8} className="w-auto">
        <HeightSelect settingKey={settingKey} />
      </PopoverContent>
    </Popover>
  );
}
