import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Lock } from 'lucide-react';
import type { WidgetChannelOption } from '@ts6/common';
import { widgetApi } from '@/api/widget.api';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { errorReason } from '@/lib/ts-errors';

interface Props {
  serverConfigId: number;
  virtualServerId: number;
  value: number[];
  onChange: (cids: number[]) => void;
  forBanners?: boolean;
}

/**
 * Picks the channels a widget shows when it is set to "selected channels" (#555). A channel is only
 * public with every channel above it, so ticking one ticks its parents and unticking one unticks
 * its children - what is ticked here is exactly what the backend shows.
 * With `forBanners` it picks the channels whose pictures are released as banners (#637): each one
 * stands for itself, and one with a password cannot be ticked, as its files stay out anyway.
 */
export function WidgetChannelPicker({ serverConfigId, virtualServerId, value, onChange, forBanners = false }: Props) {
  const { t } = useTranslation();
  const { data: channels = [], isLoading, isError, error } = useQuery({
    queryKey: ['widget-channels', serverConfigId, virtualServerId],
    queryFn: () => widgetApi.channels(serverConfigId, virtualServerId),
    enabled: serverConfigId > 0 && virtualServerId > 0,
  });

  // Tree order (each parent followed by its children, siblings as the server lists them) with the depth of each row.
  const { byCid, rows } = useMemo(() => {
    const byCid = new Map<number, WidgetChannelOption>(channels.map((c) => [c.cid, c]));
    const children = new Map<number, WidgetChannelOption[]>();
    for (const c of channels) children.set(c.pid, [...(children.get(c.pid) ?? []), c]);
    const rows: { channel: WidgetChannelOption; depth: number }[] = [];
    const seen = new Set<number>();
    const walk = (pid: number, depth: number) => {
      for (const c of children.get(pid) ?? []) {
        if (seen.has(c.cid)) continue;
        seen.add(c.cid);
        rows.push({ channel: c, depth });
        walk(c.cid, depth + 1);
      }
    };
    walk(0, 0);
    return { byCid, rows };
  }, [channels]);

  const selected = new Set(value);
  const pickable = forBanners ? channels.filter((c) => !c.hasPassword) : channels;
  const toggle = (cid: number, on: boolean) => {
    const next = new Set(selected);
    if (forBanners) {
      if (on) next.add(cid); else next.delete(cid);
    } else if (on) {
      for (let cur = byCid.get(cid); cur && !next.has(cur.cid); cur = byCid.get(cur.pid)) next.add(cur.cid);
    } else {
      const drop = (id: number) => { next.delete(id); channels.filter((c) => c.pid === id).forEach((c) => drop(c.cid)); };
      drop(cid);
    }
    onChange([...next]);
  };

  if (isLoading) return <p className="text-sm text-muted-foreground">{t('common.loading')}</p>;
  if (isError) return <p className="text-sm text-destructive">{t('components.widgetManager.channelsLoadFailed')} {errorReason(error, t)}</p>;

  return (
    <div role="group" aria-label={t(forBanners ? 'components.widgetManager.bannerChannels' : 'components.widgetManager.channelVisibility')} className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => onChange(pickable.map((c) => c.cid))}>
          {t('components.widgetManager.selectAllChannels')}
        </Button>
        <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => onChange([])}>
          {t('components.widgetManager.selectNoChannels')}
        </Button>
        <span className="text-xs text-muted-foreground self-center">
          {t('components.widgetManager.channelsSelected', { count: channels.filter((c) => selected.has(c.cid)).length, total: channels.length })}
        </span>
      </div>
      <div className="max-h-64 overflow-y-auto rounded-md border p-2 space-y-0.5">
        {rows.map(({ channel: c, depth }) => (
          <label key={c.cid} className="flex items-center gap-2 text-sm py-0.5 cursor-pointer min-w-0" style={{ paddingLeft: depth * 16 }}>
            <Checkbox checked={selected.has(c.cid)} disabled={forBanners && c.hasPassword && !selected.has(c.cid)} onCheckedChange={(v) => toggle(c.cid, v === true)} />
            <span className="truncate">{c.name}</span>
            {c.hasPassword && <Lock className="h-3 w-3 shrink-0 text-muted-foreground" aria-label={t('components.publicPage.passwordChannel')} />}
          </label>
        ))}
      </div>
    </div>
  );
}
