import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  isValidTimeZone, MODERATION_LIMITS, MODERATION_NOTICE_PLACEHOLDERS, MODERATION_NOTICE_TEXTS, MODERATION_RULE_ACTIONS, moderationRuleProblem, renderWarningNotice,
  type ModerationNoticeSettings, type ModerationNoticeTexts, type ModerationRuleAction, type ModerationSettings, type ModerationSettingsView,
} from '@ts6/common';
import { Plus, Trash2 } from 'lucide-react';
import { moderationApi } from '@/api/moderation.api';
import { settingsApi } from '@/api/settings.api';
import { noticeLanguage, useModerationAction, useModerationSettings } from '@/hooks/use-moderation';
import { draftOf, NEW_RULE, ruleOf, type RuleDraft } from '@/lib/moderation-rules';
import { RetentionField } from '@/components/temporary-groups/TemporaryGroups';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { SectionCard } from './parts';

/** Saves one part of the settings; the others stay as they are stored. */
function useSavePart() {
  const qc = useQueryClient();
  return useModerationAction(async (c, s, part: Partial<ModerationSettings>) => {
    const { settings } = await moderationApi.saveSettings(c, s, part);
    qc.setQueryData<ModerationSettingsView>(['moderation', c, s, 'settings'], (old) => old && { ...old, settings });
  }, (tr) => tr('pages.moderation.toasts.saved'));
}

const unknownGroup = (view: ModerationSettingsView, id: number, t: TFunction) => (view.groups ? t('pages.portalSettings.unknownGroup', { id }) : `#${id}`);

/** Admin only: what holds for this virtual server, and how long the history is kept (all servers). */
export function ModerationSettingsTab() {
  const { t } = useTranslation();
  const { data, error, isLoading } = useModerationSettings();
  const save = useSavePart();
  if (isLoading) return <PageLoader />;
  if (!data) return <LoadError error={error} />;
  return (
    <div className="space-y-5">
      <SectionCard title={t('pages.moderation.settings.complaintsTitle')}>
        <div className="flex items-center gap-2">
          <Switch id="moderation-complaints" checked={data.settings.complaints} disabled={save.isPending} onCheckedChange={(complaints) => save.mutate({ complaints })} />
          <Label htmlFor="moderation-complaints">{t('pages.moderation.settings.complaints')}</Label>
        </div>
        <p className="mt-2 text-muted-foreground">{t('pages.moderation.settings.complaintsHint')}</p>
      </SectionCard>
      <NoticeCard view={data} />
      <PunishmentGroupsCard view={data} />
      <RulesCard view={data} />
      <SectionCard title={t('pages.moderation.settings.historyTitle')}>
        <p className="mb-3 text-muted-foreground">{t('pages.moderation.settings.historyHint')}</p>
        <RetentionField name="moderation" label={t('pages.moderation.settings.retention')} load={settingsApi.moderationRetention} save={settingsApi.setModerationRetention} />
      </SectionCard>
    </div>
  );
}

/** What a warned client gets to read. */
function NoticeCard({ view }: { view: ModerationSettingsView }) {
  const { t, i18n } = useTranslation();
  const language = noticeLanguage(i18n.language);
  const save = useSavePart();
  // null: nothing changed, the fields follow what is stored.
  const [draft, setDraft] = useState<ModerationNoticeSettings | null>(null);
  const notice = draft ?? view.settings.notice;
  const setText = (key: keyof ModerationNoticeTexts, text: string) => setDraft({ ...notice, texts: { ...notice.texts!, [key]: text } });
  const empty = !!notice.texts && !(notice.texts.expiring.trim() && notice.texts.permanent.trim());
  const badZone = !isValidTimeZone(notice.timeZone);
  const dirty = JSON.stringify(notice) !== JSON.stringify(view.settings.notice);
  const preview = (expiresAt: number | null) => (badZone ? '' : renderWarningNotice(notice, language, { client: 'Anna', reason: t('pages.moderation.settings.sampleReason'), expiresAt }));
  const shown = { expiring: preview(Date.now() + 30 * 86_400_000), permanent: preview(null) };
  return (
    <SectionCard title={t('pages.moderation.settings.noticeTitle')}>
      <div className="space-y-3">
        <p className="text-muted-foreground">{t('pages.moderation.settings.noticeHint')}</p>
        <div className="flex items-center gap-2">
          <Switch id="moderation-own-texts" checked={notice.texts !== null} onCheckedChange={(own) => setDraft({ ...notice, texts: own ? view.settings.notice.texts ?? MODERATION_NOTICE_TEXTS[language] : null })} />
          <Label htmlFor="moderation-own-texts">{t('pages.moderation.settings.ownTexts')}</Label>
        </div>
        {(['expiring', 'permanent'] as const).map((key) => (
          <div key={key} className="space-y-1">
            <Label htmlFor={notice.texts ? `moderation-text-${key}` : undefined} className="text-xs">{t(`pages.moderation.settings.texts.${key}`)}</Label>
            {notice.texts && <Textarea id={`moderation-text-${key}`} rows={2} maxLength={MODERATION_LIMITS.noticeTextMax} value={notice.texts[key]} onChange={(e) => setText(key, e.target.value)} />}
            <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{t('pages.temporaryGroups.notices.preview')}: {shown[key]}</p>
          </div>
        ))}
        {notice.texts && <p className="text-xs text-muted-foreground">{t('pages.temporaryGroups.notices.placeholders')}: {MODERATION_NOTICE_PLACEHOLDERS.map((p) => `{${p}}`).join(' ')}</p>}
        <div className="space-y-1">
          <Label htmlFor="moderation-zone" className="text-xs">{t('pages.moderation.settings.timeZone')}</Label>
          <Input id="moderation-zone" className="h-8 max-w-xs" value={notice.timeZone} aria-invalid={badZone} onChange={(e) => setDraft({ ...notice, timeZone: e.target.value.trim() })} />
          <p className="text-xs text-muted-foreground">{t('pages.temporaryGroups.notices.timeZoneHint')}</p>
        </div>
        {(empty || badZone) && <p role="alert" className="text-destructive">{t(empty ? 'pages.temporaryGroups.notices.textEmpty' : 'pages.temporaryGroups.notices.timeZoneInvalid')}</p>}
        <SaveButton disabled={!dirty || empty || badZone} busy={save.isPending} onClick={() => save.mutate({ notice }, { onSuccess: () => setDraft((d) => (d === notice ? null : d)) })} />
      </div>
    </SectionCard>
  );
}

function SaveButton({ disabled, busy, onClick }: { disabled: boolean; busy: boolean; onClick: () => void }) {
  const { t } = useTranslation();
  return <Button size="sm" disabled={disabled || busy} onClick={onClick}>{busy ? t('common.saving') : t('common.save')}</Button>;
}

function PunishmentGroupsCard({ view }: { view: ModerationSettingsView }) {
  const { t } = useTranslation();
  const save = useSavePart();
  // null: nothing changed, the boxes follow what is stored.
  const [draft, setIds] = useState<number[] | null>(null);
  const ids = draft ?? view.settings.punishmentGroupIds;
  const groups = view.groups ?? [];
  // A group that is gone stays listed while it is ticked, or it could not be taken out.
  const rows = [...groups, ...ids.filter((id) => !groups.some((g) => g.sgid === id)).map((id) => ({ sgid: id, name: unknownGroup(view, id, t), blocked: null }))];
  const dirty = [...ids].sort((a, b) => a - b).join() !== [...view.settings.punishmentGroupIds].sort((a, b) => a - b).join();
  const tooMany = ids.length > MODERATION_LIMITS.punishmentGroupsMax;
  return (
    <SectionCard title={t('pages.moderation.settings.groupsTitle')}>
      <p className="mb-3 text-muted-foreground">{t('pages.moderation.settings.groupsHint')}</p>
      {!view.groups && <p role="alert" className="mb-3 text-destructive">{t('pages.moderation.settings.groupsUnreadable')}</p>}
      <div role="group" aria-label={t('pages.moderation.settings.groupsTitle')} className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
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
      {tooMany && <p role="alert" className="mb-2 text-destructive">{t('pages.moderation.settings.tooMany', { max: MODERATION_LIMITS.punishmentGroupsMax })}</p>}
      <SaveButton disabled={!dirty || tooMany} busy={save.isPending} onClick={() => save.mutate({ punishmentGroupIds: ids }, { onSuccess: () => setIds((d) => (d === ids ? null : d)) })} />
    </SectionCard>
  );
}

/** "From 3 active warnings within 30 days: suggest a ban for 1 day". */
function RulesCard({ view }: { view: ModerationSettingsView }) {
  const { t } = useTranslation();
  const save = useSavePart();
  const [draft, setDraft] = useState<RuleDraft[] | null>(null);
  const { rules: stored, punishmentGroupIds } = view.settings;
  const drafts = draft ?? stored.map(draftOf);
  const rules = drafts.map(ruleOf);
  const set = (i: number, patch: Partial<RuleDraft>) => setDraft(drafts.map((d, at) => (at === i ? { ...d, ...patch } : d)));
  // As the backend sorts and compares them, only the content counts.
  const dirty = JSON.stringify(rules) !== JSON.stringify(stored);
  const wrong = rules.map((r) => moderationRuleProblem(r, punishmentGroupIds) !== null);
  const groupName = (id: number) => view.groups?.find((g) => g.sgid === id)?.name ?? unknownGroup(view, id, t);
  const setAction = (i: number, action: ModerationRuleAction) => {
    const { sgid, unit } = drafts[i];
    set(i, { action, unit: action === 'group' && unit === 'permanent' ? 'days' : unit, sgid: sgid ?? (punishmentGroupIds.length === 1 ? punishmentGroupIds[0] : null) });
  };
  return (
    <SectionCard title={t('pages.moderation.settings.rulesTitle')}>
      <p className="mb-3 text-muted-foreground">{t('pages.moderation.settings.rulesHint')}</p>
      {drafts.length === 0 && <p className="mb-3">{t('pages.moderation.settings.noRules')}</p>}
      <ul className="mb-3 space-y-3">
        {drafts.map((d, i) => (
          // The rows have no identity of their own; every field is controlled.
          <li key={i} aria-label={t('pages.moderation.settings.rule', { number: i + 1 })} className="flex flex-wrap items-end gap-2 rounded-md border border-border p-3">
            <div className="space-y-1">
              <Label htmlFor={`rule-${i}-warnings`} className="text-xs">{t('pages.moderation.settings.ruleWarnings')}</Label>
              <Input id={`rule-${i}-warnings`} type="number" min={1} max={MODERATION_LIMITS.ruleWarningsMax} className="h-9 w-28" value={d.warnings} onChange={(e) => set(i, { warnings: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`rule-${i}-days`} className="text-xs">{t('pages.moderation.settings.ruleDays')}</Label>
              <Input id={`rule-${i}-days`} type="number" min={1} max={MODERATION_LIMITS.ruleDaysMax} className="h-9 w-28" value={d.days} onChange={(e) => set(i, { days: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`rule-${i}-action`} className="text-xs">{t('pages.moderation.settings.ruleAction')}</Label>
              <Select value={d.action} onValueChange={(v) => setAction(i, v as ModerationRuleAction)}>
                <SelectTrigger id={`rule-${i}-action`} className="h-9 w-44"><SelectValue /></SelectTrigger>
                <SelectContent>{MODERATION_RULE_ACTIONS.map((a) => <SelectItem key={a} value={a} disabled={a === 'group' && punishmentGroupIds.length === 0}>{t(`pages.moderation.settings.ruleActions.${a}`)}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            {d.action === 'group' && (
              <div className="min-w-0 space-y-1">
                <Label htmlFor={`rule-${i}-group`} className="text-xs">{t('pages.moderation.punishments.group')}</Label>
                <Select value={d.sgid === null ? '' : String(d.sgid)} onValueChange={(v) => set(i, { sgid: Number(v) })}>
                  <SelectTrigger id={`rule-${i}-group`} className="h-9 w-44"><SelectValue placeholder={t('pages.moderation.punishments.choose')} /></SelectTrigger>
                  <SelectContent>{punishmentGroupIds.map((id) => <SelectItem key={id} value={String(id)}>{groupName(id)}</SelectItem>)}</SelectContent>
                </Select>
              </div>
            )}
            {d.action !== 'kick' && (
              <div className="space-y-1">
                <Label htmlFor={d.unit === 'permanent' ? `rule-${i}-unit` : `rule-${i}-amount`} className="text-xs">{t('pages.moderation.settings.ruleDuration')}</Label>
                <div className="flex gap-2">
                  {d.unit !== 'permanent' && <Input id={`rule-${i}-amount`} type="number" min={1} inputMode="decimal" className="h-9 w-20" value={d.amount} onChange={(e) => set(i, { amount: e.target.value })} />}
                  <Select value={d.unit} onValueChange={(v) => set(i, { unit: v as RuleDraft['unit'] })}>
                    <SelectTrigger id={`rule-${i}-unit`} className="h-9 w-32" aria-label={t('pages.temporaryGroups.deadline.unit')}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {(['minutes', 'hours', 'days'] as const).map((u) => <SelectItem key={u} value={u}>{t(`pages.temporaryGroups.deadline.units.${u}`)}</SelectItem>)}
                      {d.action === 'ban' && <SelectItem value="permanent">{t('common.duration.permanent')}</SelectItem>}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}
            <Button size="icon" variant="ghost" className="ml-auto h-9 w-9 text-muted-foreground hover:text-destructive" aria-label={t('pages.moderation.settings.removeRule')} title={t('pages.moderation.settings.removeRule')} onClick={() => setDraft(drafts.filter((_, at) => at !== i))}><Trash2 className="h-4 w-4" aria-hidden /></Button>
            {wrong[i] && <p role="alert" className="w-full text-xs text-destructive">{t('pages.moderation.settings.ruleInvalid', { warnings: MODERATION_LIMITS.ruleWarningsMax, days: MODERATION_LIMITS.ruleDaysMax })}</p>}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={drafts.length >= MODERATION_LIMITS.rulesMax} onClick={() => setDraft([...drafts, NEW_RULE])}><Plus className="mr-1.5 h-4 w-4" aria-hidden />{t('pages.moderation.settings.addRule')}</Button>
        <SaveButton disabled={!dirty || wrong.some(Boolean)} busy={save.isPending} onClick={() => save.mutate({ rules }, { onSuccess: () => setDraft((d) => (d === draft ? null : d)) })} />
      </div>
    </SectionCard>
  );
}
