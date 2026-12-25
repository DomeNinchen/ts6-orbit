import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Settings2, Users } from 'lucide-react';
import { toast } from 'sonner';
import {
  CHANNEL_TREE_IDLE_MINUTES_DEFAULT, ONLINE_GROUPS_LIMIT_DEFAULT, ONLINE_GROUPS_LIMIT_MAX, ONLINE_GROUPS_MAX_GROUPS, type OnlineGroupChoice,
} from '@ts6/common';
import { dashboardApi } from '@/api/dashboard.api';
import { useServerGroups } from '@/hooks/use-groups';
import { useSaveUserSetting, useUserSettings } from '@/hooks/use-user-settings';
import { useServerStore } from '@/stores/server.store';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { TooltipProvider } from '@/components/ui/tooltip';
import { HeightArea, HeightButton } from '@/components/shared/AreaHeight';
import { MuteIcon, PresenceIcon, isIdle } from '@/components/shared/ClientStatusIcons';
import { cn } from '@/lib/utils';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { errorReason } from '@/lib/ts-errors';
import type { TileProps } from './tile-types';

const REFRESH_MS = 10_000;

/** The server's regular groups (type 1) - templates and query groups have no online members to show. */
function regularGroups(data: unknown): { sgid: number; name: string }[] {
  return (Array.isArray(data) ? data : [])
    .filter((g: any) => String(g.type) === '1')
    .map((g: any) => ({ sgid: Number(g.sgid), name: String(g.name ?? '') }));
}

/** Picks the groups and their limits; saved to the user's account for this virtual server only. */
function ChoiceEditor({ groups, choices, onSave, saving }: {
  groups: { sgid: number; name: string }[];
  choices: OnlineGroupChoice[];
  onSave: (next: OnlineGroupChoice[]) => void;
  saving: boolean;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(choices);
  useEffect(() => setDraft(choices), [choices]);
  const chosen = new Map(draft.map((c) => [c.sgid, c]));
  const toggle = (sgid: number) => setDraft((d) => (chosen.has(sgid)
    ? d.filter((c) => c.sgid !== sgid)
    : [...d, { sgid, limit: ONLINE_GROUPS_LIMIT_DEFAULT }]));
  const setLimit = (sgid: number, raw: string) => {
    const n = Math.min(ONLINE_GROUPS_LIMIT_MAX, Math.max(1, Math.trunc(Number(raw)) || 1));
    setDraft((d) => d.map((c) => (c.sgid === sgid ? { ...c, limit: n } : c)));
  };
  const full = draft.length >= ONLINE_GROUPS_MAX_GROUPS;

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">{t('pages.dashboard.onlineGroups.editHint', { max: ONLINE_GROUPS_LIMIT_MAX })}</p>
      <ul className="max-h-64 space-y-1 overflow-y-auto pr-1">
        {groups.map((g) => {
          const choice = chosen.get(g.sgid);
          const id = `online-group-${g.sgid}`;
          return (
            <li key={g.sgid} className="flex items-center gap-2">
              <Checkbox id={id} checked={!!choice} disabled={!choice && full} onCheckedChange={() => toggle(g.sgid)} />
              <label htmlFor={id} className="min-w-0 flex-1 truncate text-sm">{g.name}</label>
              {choice && (
                <Input
                  type="number"
                  min={1}
                  max={ONLINE_GROUPS_LIMIT_MAX}
                  value={choice.limit}
                  onChange={(e) => setLimit(g.sgid, e.target.value)}
                  className="h-7 w-16"
                  aria-label={t('pages.dashboard.onlineGroups.limitFor', { name: g.name })}
                />
              )}
            </li>
          );
        })}
      </ul>
      <div className="flex justify-end">
        <Button size="sm" onClick={() => onSave(draft)} disabled={saving}>{t('common.save')}</Button>
      </div>
    </div>
  );
}

/**
 * The connected members of the server groups this user picked (per virtual server): up to the
 * group's limit by nickname with their channel and status, and "+N more" for the rest. Who counts follows the
 * dashboard's online filter; the backend works that out, as only admins may read the filter.
 */
export function OnlineGroupsTile({ className }: TileProps) {
  const { t } = useTranslation();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const serverKey = `${c}:${s}`;
  const { data: settings } = useUserSettings();
  // The channel tree's own threshold, so a client is idle in both places or in neither.
  const idleAfterMs = (settings?.channelTreeIdleMinutes ?? CHANNEL_TREE_IDLE_MINUTES_DEFAULT) * 60_000;
  const save = useSaveUserSetting('onlineGroups');
  const { data: groupData, error: groupsError } = useServerGroups();
  const groups = useMemo(() => regularGroups(groupData), [groupData]);
  const names = useMemo(() => new Map(groups.map((g) => [g.sgid, g.name])), [groups]);
  // A group deleted on the server meanwhile is skipped rather than shown as a bare number.
  const choices = useMemo(
    () => (settings?.onlineGroups?.[serverKey] ?? []).filter((ch) => groupData === undefined || names.has(ch.sgid)),
    [settings, serverKey, names, groupData],
  );
  const [open, setOpen] = useState(false);

  const query = choices.map((ch) => `${ch.sgid}:${ch.limit}`).join(',');
  const { data: lists, error: listsError } = useQuery({
    queryKey: ['online-groups', c, s, query],
    queryFn: () => dashboardApi.onlineGroups(c!, s!, query),
    enabled: !!c && !!s && choices.length > 0,
    refetchInterval: REFRESH_MS,
  });

  const store = (next: OnlineGroupChoice[]) => {
    const all = { ...(settings?.onlineGroups ?? {}) };
    if (next.length > 0) all[serverKey] = next;
    else delete all[serverKey];
    save.mutate(Object.keys(all).length > 0 ? all : null, {
      onSuccess: () => { setOpen(false); toast.success(t('pages.dashboard.onlineGroups.saved')); },
      onError: (err) => toast.error(t('pages.dashboard.onlineGroups.saveFailed'), { description: errorReason(err, t) }),
    });
  };

  return (
    <Card className={cn('card-hero', className)}>
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0 pb-2">
        <CardTitle className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
          <Users className="h-4 w-4 text-primary" aria-hidden />
          {t('pages.dashboard.onlineGroups.title')}
        </CardTitle>
        <div className="flex items-center">
          <HeightButton settingKey="onlineGroupsHeight" name={t('pages.dashboard.onlineGroups.title')} />
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={t('pages.dashboard.onlineGroups.choose')} disabled={!settings}>
                <Settings2 className="h-4 w-4" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" collisionPadding={8} className="w-72 max-h-(--radix-popover-content-available-height) overflow-y-auto">
              {groupsError && !groupData && <LoadError error={groupsError} />}
              <ChoiceEditor groups={groups} choices={choices} onSave={store} saving={save.isPending} />
            </PopoverContent>
          </Popover>
        </div>
      </CardHeader>
      <CardContent className="pt-0">
        <HeightArea settingKey="onlineGroupsHeight" className="space-y-3">
          {listsError && !lists && <LoadError error={listsError} />}
          {/* Without the settings (the dashboard says why) nothing is known about the choice; saving one would drop those of other servers. */}
          {settings && choices.length === 0 && (
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">{t('pages.dashboard.onlineGroups.empty')}</p>
              <Button size="sm" variant="outline" className="focus-visible:ring-inset" onClick={() => setOpen(true)}>{t('pages.dashboard.onlineGroups.choose')}</Button>
            </div>
          )}
          {choices.map((ch) => {
            const list = lists?.find((l) => l.sgid === ch.sgid);
            const more = list ? list.total - list.members.length : 0;
            return (
              <section key={ch.sgid} className="space-y-1">
                <h3 className="flex items-baseline justify-between gap-2 text-xs font-semibold">
                  <span className="truncate">{names.get(ch.sgid) ?? `#${ch.sgid}`}</span>
                  {list && <span className="font-mono-data text-muted-foreground">{list.total}</span>}
                </h3>
                {list && list.total === 0 && <p className="text-xs text-muted-foreground">{t('pages.dashboard.onlineGroups.nobody')}</p>}
                {list && list.members.length > 0 && (
                  <TooltipProvider delayDuration={300}>
                    <ul className="space-y-0.5 text-sm">
                      {list.members.map((m) => {
                        const idle = isIdle(m, idleAfterMs);
                        return (
                          <li key={m.clid} className="flex items-center justify-between gap-2">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <PresenceIcon client={m} idleAfterMs={idleAfterMs} />
                              <span className={cn('truncate', (idle || m.away) && 'text-muted-foreground')}>{m.nickname}</span>
                              <MuteIcon client={m} />
                            </span>
                            <span className="min-w-0 shrink truncate text-xs text-muted-foreground" title={m.channel}>{m.channel}</span>
                          </li>
                        );
                      })}
                    </ul>
                  </TooltipProvider>
                )}
                {more > 0 && <p className="text-xs text-muted-foreground">{t('pages.dashboard.onlineGroups.more', { count: more })}</p>}
              </section>
            );
          })}
        </HeightArea>
      </CardContent>
    </Card>
  );
}
