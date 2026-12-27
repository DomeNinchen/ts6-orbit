import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { MODERATION_LIMITS, type ModerationSettingsView } from '@ts6/common';
import { moderationApi } from '@/api/moderation.api';
import { settingsApi } from '@/api/settings.api';
import { useModerationAction, useModerationSettings } from '@/hooks/use-moderation';
import { RetentionField } from '@/components/temporary-groups/TemporaryGroups';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { SectionCard } from './parts';

/** Admin only: the punishment groups of this virtual server, and how long the history is kept (all servers). */
export function ModerationSettingsTab() {
  const { t } = useTranslation();
  const { data, error, isLoading } = useModerationSettings();
  const qc = useQueryClient();
  // null: nothing changed, the boxes follow what is stored.
  const [draft, setIds] = useState<number[] | null>(null);
  const save = useModerationAction(async (c, s, punishmentGroupIds: number[]) => {
    const { settings } = await moderationApi.saveSettings(c, s, { punishmentGroupIds });
    qc.setQueryData<ModerationSettingsView>(['moderation', c, s, 'settings'], (old) => old && { ...old, settings });
  }, (tr) => tr('pages.moderation.toasts.saved'));

  if (isLoading) return <PageLoader />;
  if (!data) return <LoadError error={error} />;
  const ids = draft ?? data.settings.punishmentGroupIds;
  const groups = data.groups ?? [];
  // A group that is gone stays listed while it is ticked, or it could not be taken out.
  const rows = [...groups, ...ids.filter((id) => !groups.some((g) => g.sgid === id)).map((id) => ({ sgid: id, name: data.groups ? t('pages.portalSettings.unknownGroup', { id }) : `#${id}`, blocked: null }))];
  const dirty = [...ids].sort((a, b) => a - b).join() !== [...data.settings.punishmentGroupIds].sort((a, b) => a - b).join();
  const tooMany = ids.length > MODERATION_LIMITS.punishmentGroupsMax;
  return (
    <div className="space-y-5">
      <SectionCard title={t('pages.moderation.settings.groupsTitle')}>
        <p className="mb-3 text-muted-foreground">{t('pages.moderation.settings.groupsHint')}</p>
        {!data.groups && <p role="alert" className="mb-3 text-destructive">{t('pages.moderation.settings.groupsUnreadable')}</p>}
        <div role="group" aria-label={t('pages.moderation.settings.groupsTitle')} className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {rows.map((g) => {
            const ticked = ids.includes(g.sgid);
            return (
              <label key={g.sgid} className="flex min-w-0 items-center gap-2">
                <Checkbox checked={ticked} disabled={!!g.blocked && !ticked} onCheckedChange={(v) => setIds(v === true ? [...ids, g.sgid] : ids.filter((id) => id !== g.sgid))} />
                <span className="min-w-0 truncate">{g.name}{g.blocked && <span className="text-xs text-muted-foreground"> ({t(`pages.moderation.settings.blocked.${g.blocked}`)})</span>}</span>
              </label>
            );
          })}
        </div>
        {tooMany && <p role="alert" className="mt-2 text-destructive">{t('pages.moderation.settings.tooMany', { max: MODERATION_LIMITS.punishmentGroupsMax })}</p>}
        <Button size="sm" className="mt-4" disabled={!dirty || tooMany || save.isPending} onClick={() => save.mutate(ids, { onSuccess: () => setIds((d) => (d === ids ? null : d)) })}>{save.isPending ? t('common.saving') : t('common.save')}</Button>
      </SectionCard>
      <SectionCard title={t('pages.moderation.settings.historyTitle')}>
        <p className="mb-3 text-muted-foreground">{t('pages.moderation.settings.historyHint')}</p>
        <RetentionField name="moderation" label={t('pages.moderation.settings.retention')} load={settingsApi.moderationRetention} save={settingsApi.setModerationRetention} />
      </SectionCard>
    </div>
  );
}
