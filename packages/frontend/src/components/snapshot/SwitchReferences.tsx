import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { SnapshotGroupReference, SnapshotObjectKind, SnapshotRestoreOutcome, SnapshotSwitchOutcome } from '@ts6/common';
import { serversApi } from '@/api/servers.api';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { errorReason } from '@/lib/ts-errors';

/** The names the settings pages give these fields; a flow's own field names are shown as they are. */
const FIELD_LABELS: Record<string, string> = {
  'support-queue:channelId': 'pages.support.settings.channel',
  'support-queue:afkChannelIds': 'pages.support.settings.afk',
  'support-queue:vipGroupIds': 'pages.support.settings.vipGroups',
  'support-queue:supporterGroupIds': 'pages.support.settings.groups',
  'raid-protection:exemptGroupIds': 'pages.raid.settings.exemptGroups',
  'raid-protection:notifyGroupIds': 'pages.raid.settings.notifyGroups',
  'raid-protection:restrictGroupId': 'pages.raid.settings.restrictGroup',
  'rank-system:excludeGroupIds': 'pages.ranks.exclude.title',
  'rank-system:tiers': 'pages.ranks.tiers.title',
  'rank-system:multipliers': 'pages.ranks.multipliers.title',
  'rank-system:channelMultipliers': 'pages.ranks.bonus.channels',
  'portal:allowedGroups': 'pages.portalSettings.groups',
  'portal:features.groups.selectable': 'pages.portalSettings.groupSelection.title',
  'online-count:dashboard.excludedGroups': 'nav.items.dashboard',
  'online-count:widgets.excludedGroups': 'pages.dashboard.widgets',
  'widget:visibleChannels': 'components.widgetManager.channelVisibility',
  'widget:bannerChannels': 'components.widgetManager.bannerChannels',
};

/** "Support queue: Help - Supporter groups": a place in words. */
export function placeLabel(t: TFunction, r: SnapshotGroupReference): string {
  const feature = r.where === 'portal' ? /^features\.(\w+)\.groups$/.exec(r.field ?? '')?.[1] : undefined;
  const key = FIELD_LABELS[`${r.where}:${r.field}`];
  const field = feature ? t(`portal.features.${feature}.name`) : key ? t(key) : r.where === 'flow' ? r.field : undefined;
  return [`${t(`pages.snapshotCompare.restore.where.${r.where}`)}${r.detail ? `: ${r.detail}` : ''}`, field].filter(Boolean).join(' – ');
}

const placeKey = (o: { kind: SnapshotObjectKind; oldId: number }, key: string) => `${o.kind}:${o.oldId}:${key}`;

/** Restored groups and channels with the places that still name their old id: a tick per place, one button. */
export function SwitchReferences({ configId, sid, outcomes }: { configId: number; sid: number; outcomes: SnapshotRestoreOutcome[] }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [off, setOff] = useState<Set<string>>(new Set());
  const [done, setDone] = useState<Record<string, SnapshotSwitchOutcome>>({});
  const objects = outcomes.filter((o) => o.newId !== undefined && o.references.length > 0);

  // A place that failed can be tried again; one that was switched or skipped is settled.
  const open = (o: SnapshotRestoreOutcome, r: SnapshotGroupReference) => !r.blocked && (done[placeKey(o, r.key)]?.status ?? 'failed') === 'failed';
  const items = objects
    .map((o) => ({ kind: o.kind, oldId: o.oldId, places: o.references.filter((r) => open(o, r) && !off.has(placeKey(o, r.key))).map((r) => r.key) }))
    .filter((i) => i.places.length > 0);
  const count = items.reduce((n, i) => n + i.places.length, 0);

  const change = useMutation({
    mutationFn: () => serversApi.switchSnapshotReferences(configId, sid, { items }),
    onSuccess: (r) => {
      setDone((d) => ({ ...d, ...Object.fromEntries(r.outcomes.map((o) => [placeKey(o, o.key), o])) }));
      // The settings of any page may have changed.
      void queryClient.invalidateQueries();
    },
  });

  if (objects.length === 0) return null;
  const anyOpen = objects.some((o) => o.references.some((r) => open(o, r)));
  return (
    <section className="space-y-3 rounded-md border border-border p-3 text-sm" data-testid="switch-references">
      <div className="space-y-1">
        <h3 className="font-medium">{t('pages.snapshotCompare.restore.switch.title')}</h3>
        <p className="text-xs text-muted-foreground">{t('pages.snapshotCompare.restore.switch.hint')}</p>
      </div>
      {objects.map((o) => (
        <fieldset key={`${o.kind}:${o.oldId}`} className="space-y-1.5" data-testid="switch-object">
          <legend className="mb-1.5 break-words text-xs">
            <span className="font-medium">{o.createdAs ?? o.name}</span> <span className="text-muted-foreground">{t('pages.snapshotCompare.restore.idMap', { oldId: o.oldId, newId: o.newId })}</span>
          </legend>
          {o.references.map((r) => {
            const key = placeKey(o, r.key);
            const result = done[key];
            const reason = result?.reason ?? r.blocked;
            return (
              <div key={key} className="flex items-start gap-2">
                <Checkbox id={`switch-${key}`} className="mt-0.5" disabled={!open(o, r) || change.isPending} data-testid="switch-place"
                  checked={result?.status === 'switched' || (open(o, r) && !off.has(key))}
                  aria-describedby={result || reason ? `switch-note-${key}` : undefined}
                  onCheckedChange={(v) => setOff((s) => { const n = new Set(s); if (v === true) n.delete(key); else n.add(key); return n; })} />
                <div className="min-w-0">
                  <Label htmlFor={`switch-${key}`} className="break-words text-xs font-normal leading-snug">{placeLabel(t, r)}</Label>
                  {(result || reason) && (
                    <p id={`switch-note-${key}`} className={`text-[11px] ${result?.status === 'switched' ? 'text-emerald-800 dark:text-emerald-400' : result?.status === 'failed' ? 'text-destructive' : 'text-amber-800 dark:text-amber-500'}`}>
                      {result?.status === 'switched' ? t('pages.snapshotCompare.restore.switch.done')
                        : result?.status === 'failed' ? result.message
                        : t(`components.bulkResult.reason.${reason === 'gone' ? 'not-found' : reason}`)}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
        </fieldset>
      ))}
      {change.isError && <p className="text-xs text-destructive" role="alert">{errorReason(change.error, t)}</p>}
      {anyOpen && (
        <Button size="sm" variant="outline" onClick={() => change.mutate()} disabled={count === 0 || change.isPending} data-testid="switch-run">
          {change.isPending ? t('pages.snapshotCompare.restore.switch.running') : t('pages.snapshotCompare.restore.switch.run', { count })}
        </Button>
      )}
    </section>
  );
}
