import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Gavel } from 'lucide-react';
import { MODERATION_LIMITS, type ModerationFile, type ModerationRule, type ModerationSuggestion } from '@ts6/common';
import { moderationApi } from '@/api/moderation.api';
import { useCanModerate, useGroupName, useModerationAction } from '@/hooks/use-moderation';
import { formatDuration } from '@/lib/utils';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';
import { TextDialog } from './dialogs';

/** What a rule suggests, in words. */
export function useRuleText(): (rule: ModerationRule) => string {
  const { t } = useTranslation();
  const groupName = useGroupName();
  return (r) => {
    if (r.action === 'kick') return t('pages.moderation.suggestion.actions.kick');
    if (r.action === 'group') return t('pages.moderation.suggestion.actions.group', { name: groupName(r.sgid!), duration: formatDuration(r.durationMs / 1000) });
    return r.durationMs ? t('pages.moderation.suggestion.actions.ban', { duration: formatDuration(r.durationMs / 1000) }) : t('pages.moderation.suggestion.actions.banForever');
  };
}

type Ask = 'apply' | 'dismiss';

/** What the rules suggest for a client with several warnings; nothing happens until a moderator decides. */
export function SuggestionCard({ file }: { file: ModerationFile }) {
  const { t } = useTranslation();
  const ruleText = useRuleText();
  // The suggestion the dialog was opened for: the file is read again every 30 s, and a newer one must not slip in under
  // the button, nor may the dialog and what was typed vanish when it is gone. The backend then says so.
  const [asking, setAsking] = useState<{ what: Ask; suggestion: ModerationSuggestion } | null>(null);
  const apply = useModerationAction((c, s, a: { key: string; reason: string }) => moderationApi.applySuggestion(c, s, { uid: file.uid, ...a }), (tr) => tr('pages.moderation.toasts.applied'));
  const dismiss = useModerationAction((c, s, a: { key: string; reason: string }) => moderationApi.dismissSuggestion(c, s, { uid: file.uid, ...a }), (tr) => tr('pages.moderation.toasts.dismissed'));
  const shut = () => setAsking(null);
  const name = file.profile?.nickname || file.lastKnownNickname || file.uid;
  return (
    <>
      {file.suggestion && <SuggestionBar file={file} suggestion={file.suggestion} onAsk={(what) => setAsking({ what, suggestion: file.suggestion! })} />}
      {asking?.what === 'apply' && (
        <TextDialog title={`${name}: ${ruleText(asking.suggestion.rule)}`} description={t(`pages.moderation.suggestion.effect.${asking.suggestion.rule.action}`)} label={t('pages.moderation.reason')} required
          max={asking.suggestion.rule.action === 'kick' ? MODERATION_LIMITS.kickReasonMax : MODERATION_LIMITS.reasonMax}
          initial={t('pages.moderation.suggestion.reason', { count: asking.suggestion.warningIds.length })} confirmLabel={t('pages.moderation.suggestion.apply')} busy={apply.isPending} onClose={shut}
          onConfirm={(reason) => apply.mutate({ key: asking.suggestion.key, reason }, { onSuccess: shut })} />
      )}
      {asking?.what === 'dismiss' && (
        <TextDialog title={t('pages.moderation.suggestion.dismissTitle')} description={t('pages.moderation.suggestion.dismissHint')} label={t('pages.moderation.reason')} max={MODERATION_LIMITS.reasonMax} required
          confirmLabel={t('pages.moderation.suggestion.dismiss')} busy={dismiss.isPending} onClose={shut}
          onConfirm={(reason) => dismiss.mutate({ key: asking.suggestion.key, reason }, { onSuccess: shut })} />
      )}
    </>
  );
}

function SuggestionBar({ file, suggestion: { rule, warningIds }, onAsk }: { file: ModerationFile; suggestion: ModerationSuggestion; onAsk: (what: Ask) => void }) {
  const { t } = useTranslation();
  const canModerate = useCanModerate();
  const isAdmin = useAuthStore((s) => s.isAdmin());
  const can = useAuthStore((s) => s.can);
  const ruleText = useRuleText();
  const blocked = !file.profile ? file.profileMissing ?? 'unreachable'
    : file.protected && !isAdmin ? 'protected'
      : (rule.action === 'kick' && !can('clients.kick')) || (rule.action === 'ban' && !can('clients.ban')) ? 'noRight'
        : rule.action === 'kick' && !file.profile.online ? 'offline' : null;
  return (
    <section aria-label={t('pages.moderation.suggestion.title')} className="flex flex-wrap items-center gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-sm">
      <Gavel className="h-4 w-4 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1 basis-60">
        <p className="break-words font-medium">{t('pages.moderation.suggestion.title')}: {ruleText(rule)}</p>
        <p className="text-xs text-muted-foreground">{t('pages.moderation.suggestion.because', { count: warningIds.length, days: rule.days })}</p>
        {canModerate && blocked && <p className="text-xs">{t(`pages.moderation.suggestion.blocked.${blocked}`)}</p>}
      </div>
      {canModerate && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={!!blocked} onClick={() => onAsk('apply')}>{t('pages.moderation.suggestion.apply')}</Button>
          <Button size="sm" variant="outline" onClick={() => onAsk('dismiss')}>{t('pages.moderation.suggestion.dismiss')}</Button>
        </div>
      )}
    </section>
  );
}
