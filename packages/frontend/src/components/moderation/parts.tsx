import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useTranslation } from 'react-i18next';
import {
  isOpenTempGroupState, isWarningActive, MODERATION_LIMITS,
  type ModerationActionEntry, type ModerationCaseSummary, type ModerationDecisionEntry, type ModerationNoteEntry, type ModerationWarningEntry, type TemporaryGroupEntry,
} from '@ts6/common';
import { Ban, Check, CircleHelp, FolderOpen, LogOut, ArrowRightLeft, Loader2, ShieldMinus, Trash2, TriangleAlert, Undo2, UserMinus, X, type LucideIcon } from 'lucide-react';
import { moderationApi } from '@/api/moderation.api';
import { useChannels } from '@/hooks/use-channels';
import { useCanModerate, useGroupName, useModerationAction } from '@/hooks/use-moderation';
import { useAuthStore } from '@/stores/auth.store';
import { formatDuration } from '@/lib/utils';
import { formatTempDate, tempNoteText, TempStateBadge } from '@/components/temporary-groups/TemporaryGroups';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { UserAvatar, UserSentence } from '@/components/shared/UserAvatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { toast } from 'sonner';
import { TextDialog } from './dialogs';
import { useRuleText } from './Suggestion';

export const caseLink = (id: number) => `/moderation?case=${id}`;
export const fileLink = (uid: string) => `/moderation?uid=${encodeURIComponent(uid)}`;

export function SectionCard({ title, count, action, children }: { title: string; count?: number; action?: ReactNode; children: ReactNode }) {
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-3">
        <CardTitle className="text-base">{title}{count !== undefined && <span className="ml-1.5 font-normal tabular-nums text-muted-foreground">({count})</span>}</CardTitle>
        {action}
      </CardHeader>
      <CardContent className="text-sm">{children}</CardContent>
    </Card>
  );
}

const Empty = ({ children }: { children: ReactNode }) => <p className="text-muted-foreground">{children}</p>;

export function CaseStatusBadge({ status }: { status: ModerationCaseSummary['status'] }) {
  const { t } = useTranslation();
  return <Badge variant={status === 'open' ? 'warning' : 'success'} className="whitespace-nowrap">{t(`pages.moderation.status.${status}`)}</Badge>;
}

/** Where a case came from; one opened by hand needs no mark. */
export function CaseSourceBadge({ source }: { source: ModerationCaseSummary['source'] }) {
  const { t } = useTranslation();
  return source === 'manual' ? null : <Badge variant="outline" className="whitespace-nowrap">{t(`pages.moderation.sources.${source}`)}</Badge>;
}

export function CaseList({ cases, withClient }: { cases: ModerationCaseSummary[]; withClient?: boolean }) {
  const { t } = useTranslation();
  return (
    <ul className="divide-y divide-border">
      {cases.map((k) => (
        <li key={k.id}>
          <Link to={caseLink(k.id)} className="-mx-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-2 py-2.5 hover:bg-muted/50">
            <span className="min-w-0 basis-full sm:flex-1 sm:basis-0">
              <span className="block truncate font-medium"><span className="font-mono-data text-xs text-muted-foreground">#{k.id}</span> {k.title}</span>
              <span className="block break-words text-xs text-muted-foreground">
                {withClient && <>{k.clientNickname} · </>}
                {[
                  k.counts.reports > 0 && t('pages.moderation.counts.reports', { count: k.counts.reports }),
                  k.counts.warnings > 0 && t('pages.moderation.counts.warnings', { count: k.counts.warnings }),
                  k.counts.notes > 0 && t('pages.moderation.counts.notes', { count: k.counts.notes }),
                  t('pages.moderation.lastChange', { date: formatTempDate(k.updatedAt) }),
                ].filter(Boolean).join(' · ')}
              </span>
            </span>
            <span className="inline-flex max-w-[12rem] items-center gap-1.5 truncate text-xs text-muted-foreground">
              {k.userAvatar && <UserAvatar userId={k.userAvatar.userId} version={k.userAvatar.version} size={16} />}
              <span className="truncate">{k.assignee ?? t('pages.moderation.nobody')}</span>
            </span>
            <CaseSourceBadge source={k.source} />
            <CaseStatusBadge status={k.status} />
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** Asks before something is deleted for good. */
export function DeleteButton({ label, title, description, onConfirm, busy, compact }: { label: string; title: string; description: string; onConfirm: (close: () => void) => void; busy: boolean; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {compact
        ? <Button type="button" size="icon" variant="ghost" className="h-7 w-7 shrink-0 text-muted-foreground hover:text-destructive" aria-label={label} title={label} onClick={() => setOpen(true)}><Trash2 className="h-3.5 w-3.5" aria-hidden /></Button>
        : <Button type="button" size="sm" variant="outline" className="text-destructive hover:text-destructive" onClick={() => setOpen(true)}><Trash2 className="mr-1.5 h-4 w-4" aria-hidden />{label}</Button>}
      <ConfirmDialog open={open} onOpenChange={setOpen} title={title} description={description} confirmLabel={label} destructive loading={busy} onConfirm={() => onConfirm(() => setOpen(false))} />
    </>
  );
}

function WarningStateBadge({ warning: w }: { warning: ModerationWarningEntry }) {
  const { t } = useTranslation();
  const state = isWarningActive(w) ? 'active' : w.liftedAt ? 'lifted' : 'expired';
  return <Badge variant={state === 'active' ? 'warning' : 'secondary'} className="whitespace-nowrap">{t(`pages.moderation.warnings.states.${state}`)}</Badge>;
}

/** How the client heard about it. */
export function NoticeFact({ notice: n }: { notice: ModerationWarningEntry['notice'] }) {
  const { t } = useTranslation();
  const told = (n?.sent ?? []).map((way) => t('pages.moderation.warnings.told', { ways: t(`pages.temporaryGroups.notice.channels.${way}`), date: formatTempDate((way === 'message' && n!.messageAt) || n!.at) }));
  return (
    <span className="block break-words">
      {told.length > 0 ? told.join(' · ') : t('pages.moderation.warnings.notTold')}
      {n?.waiting && <> · {t('pages.temporaryGroups.notice.waiting')}</>}
      {n?.error && <> · {t('pages.moderation.warnings.noticeError', { reason: n.error })}</>}
    </span>
  );
}

/** Who gave a warning and until when it counts, how the client was told, and how it was lifted. */
function WarningFacts({ warning: w }: { warning: ModerationWarningEntry }) {
  const { t } = useTranslation();
  return (
    <>
      <UserSentence avatar={w.userAvatar} name={w.createdBy} text={(name) => t('pages.moderation.by', { name, date: formatTempDate(w.createdAt) })} />
      {' · '}{w.expiresAt ? t('pages.moderation.warnings.until', { date: formatTempDate(w.expiresAt) }) : t('pages.moderation.warnings.noExpiry')}
      <NoticeFact notice={w.notice} />
      {w.liftedAt && <span className="block break-words">{t('pages.moderation.warnings.liftedBy', { name: w.liftedBy, date: formatTempDate(w.liftedAt), reason: w.liftReason })}</span>}
    </>
  );
}

export function WarningsCard({ warnings, action, withCase }: { warnings: ModerationWarningEntry[]; action?: ReactNode; withCase?: boolean }) {
  const { t } = useTranslation();
  const canModerate = useCanModerate();
  const isAdmin = useAuthStore((s) => s.isAdmin());
  const [lifting, setLifting] = useState<ModerationWarningEntry | null>(null);
  const lift = useModerationAction((c, s, a: { id: number; reason: string }) => moderationApi.liftWarning(c, s, a.id, a.reason), (tr) => tr('pages.moderation.toasts.lifted'));
  const remove = useModerationAction((c, s, id: number) => moderationApi.deleteWarning(c, s, id), (tr) => tr('pages.moderation.toasts.deleted'));
  return (
    <SectionCard title={t('pages.moderation.warnings.title')} count={warnings.length} action={action}>
      {warnings.length === 0 ? <Empty>{t('pages.moderation.warnings.empty')}</Empty> : (
        <ul className="divide-y divide-border">
          {warnings.map((w) => {
            const active = isWarningActive(w);
            return (
              <li key={w.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2.5">
                <div className="min-w-0 flex-1 basis-48">
                  <p className={active ? 'whitespace-pre-wrap break-words font-medium' : 'whitespace-pre-wrap break-words text-muted-foreground'}>{w.reason}</p>
                  <p className="text-xs text-muted-foreground">
                    <WarningFacts warning={w} />
                    {withCase && <Link to={caseLink(w.caseId)} className="underline-offset-2 hover:underline">{t('pages.moderation.caseNumber', { id: w.caseId })}</Link>}
                  </p>
                </div>
                <WarningStateBadge warning={w} />
                {active && canModerate && (
                  <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setLifting(w)}><Undo2 className="mr-1 h-3 w-3" aria-hidden />{t('pages.moderation.warnings.lift')}</Button>
                )}
                {isAdmin && (
                  <DeleteButton compact label={t('common.delete')} title={t('pages.moderation.warnings.deleteTitle')} description={t('pages.moderation.warnings.deleteDescription')}
                    busy={remove.isPending} onConfirm={(close) => remove.mutate(w.id, { onSettled: close })} />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {lifting && (
        <TextDialog title={t('pages.moderation.warnings.liftTitle')} description={lifting.reason} label={t('pages.moderation.reason')} max={MODERATION_LIMITS.reasonMax} required
          confirmLabel={t('pages.moderation.warnings.lift')} busy={lift.isPending} onClose={() => setLifting(null)}
          onConfirm={(reason) => lift.mutate({ id: lifting.id, reason }, { onSuccess: () => setLifting(null) })} />
      )}
    </SectionCard>
  );
}

/** Internal notes with the field for a new one (not while `closed`: the backend would refuse it). */
export function NotesCard({ notes, to, withCase, closed }: { notes: ModerationNoteEntry[]; to: { caseId: number } | { uid: string }; withCase?: boolean; closed?: boolean }) {
  const { t } = useTranslation();
  const canModerate = useCanModerate();
  const isAdmin = useAuthStore((s) => s.isAdmin());
  const [draft, setDraft] = useState('');
  const add = useModerationAction((c, s, text: string) => moderationApi.addNote(c, s, to, text), (tr) => tr('pages.moderation.toasts.noteAdded'));
  const remove = useModerationAction((c, s, id: number) => moderationApi.deleteNote(c, s, id), (tr) => tr('pages.moderation.toasts.deleted'));
  return (
    <SectionCard title={t('pages.moderation.notes.title')} count={notes.length}>
      <p className="mb-3 text-xs text-muted-foreground">{t('pages.moderation.notes.hint')}</p>
      {canModerate && !closed && (
        <form className="mb-3 space-y-2" onSubmit={(e) => { e.preventDefault(); if (draft.trim()) add.mutate(draft, { onSuccess: () => setDraft((d) => (d === draft ? '' : d)) }); }}>
          <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={MODERATION_LIMITS.noteMax} aria-label={t('pages.moderation.notes.new')} placeholder={t('pages.moderation.notes.new')} />
          <Button type="submit" size="sm" disabled={!draft.trim() || add.isPending}>
            {add.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden />}{t('pages.moderation.notes.add')}
          </Button>
        </form>
      )}
      {notes.length === 0 ? <Empty>{t('pages.moderation.notes.empty')}</Empty> : (
        <ul className="divide-y divide-border">
          {notes.map((n) => (
            <li key={n.id} className="flex items-start gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="whitespace-pre-wrap break-words">{n.text}</p>
                <p className="text-xs text-muted-foreground">
                  <UserSentence avatar={n.userAvatar} name={n.createdBy} text={(name) => t('pages.moderation.by', { name, date: formatTempDate(n.createdAt) })} />
                  {withCase && n.caseId !== null && <> · <Link to={caseLink(n.caseId)} className="underline-offset-2 hover:underline">{t('pages.moderation.caseNumber', { id: n.caseId })}</Link></>}
                </p>
              </div>
              {isAdmin && (
                <DeleteButton compact label={t('common.delete')} title={t('pages.moderation.notes.deleteTitle')} description={t('pages.moderation.notes.deleteDescription')}
                  busy={remove.isPending} onConfirm={(close) => remove.mutate(n.id, { onSettled: close })} />
              )}
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

// ---- lines of the history ------------------------------------------------------

function Line({ icon: Icon, title, badge, children, action }: { icon: LucideIcon; title: ReactNode; badge?: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <li className="flex items-start gap-3 py-2.5">
      <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1"><span className="min-w-0 break-words font-medium">{title}</span>{badge}</div>
        <div className="break-words text-xs text-muted-foreground">{children}</div>
      </div>
      {action}
    </li>
  );
}

const ACTION_ICON: Record<ModerationActionEntry['kind'], LucideIcon> = { kick: LogOut, 'channel-kick': LogOut, ban: Ban, move: ArrowRightLeft };

/** A kick, ban or move the manager carried out. */
export function ActionLine({ action: a, withCase }: { action: ModerationActionEntry; withCase?: boolean }) {
  const { t } = useTranslation();
  const { data: channels } = useChannels();
  const channel = a.channelId === null ? '' : (Array.isArray(channels) && channels.find((ch: any) => Number(ch.cid) === a.channelId)?.channel_name) || `#${a.channelId}`;
  const over = a.kind === 'ban' && !a.liftedAt && !!a.durationSeconds && Date.parse(a.createdAt) + a.durationSeconds * 1000 <= Date.now();
  return (
    <Line icon={ACTION_ICON[a.kind]} title={t(`pages.moderation.actions.${a.kind}`, { channel, duration: a.durationSeconds === null ? '' : formatDuration(a.durationSeconds) })}
      badge={a.liftedAt ? <Badge variant="secondary">{t('pages.moderation.banLifted')}</Badge> : over && <Badge variant="secondary">{t('pages.moderation.warnings.states.expired')}</Badge>}>
      {a.reason && <span className="block whitespace-pre-wrap text-foreground">{a.reason}</span>}
      <UserSentence avatar={a.userAvatar} name={a.actor} text={(name) => t(`pages.moderation.actors.${a.source}`, { name, date: formatTempDate(a.createdAt) })} />
      {withCase && a.caseId !== null && <> · <Link to={caseLink(a.caseId)} className="underline-offset-2 hover:underline">{t('pages.moderation.caseNumber', { id: a.caseId })}</Link></>}
      {a.liftedAt && <span className="block">{t('pages.moderation.banLiftedBy', { name: a.liftedBy, date: formatTempDate(a.liftedAt) })}</span>}
    </Line>
  );
}

export function WarningLine({ warning: w }: { warning: ModerationWarningEntry }) {
  const { t } = useTranslation();
  return <Line icon={TriangleAlert} title={t('pages.moderation.warnings.one')} badge={<WarningStateBadge warning={w} />}><span className="block whitespace-pre-wrap text-foreground">{w.reason}</span><WarningFacts warning={w} /></Line>;
}

export function CaseLine({ entry: k }: { entry: ModerationCaseSummary }) {
  const { t } = useTranslation();
  return (
    <Line icon={FolderOpen} title={<Link to={caseLink(k.id)} className="underline-offset-2 hover:underline">{t('pages.moderation.caseNumber', { id: k.id })}: {k.title}</Link>} badge={<><CaseSourceBadge source={k.source} /><CaseStatusBadge status={k.status} /></>}>
      {t('pages.moderation.openedBy', { name: k.createdBy, date: formatTempDate(k.createdAt) })}
    </Line>
  );
}

export function DecisionLine({ decision: d }: { decision: ModerationDecisionEntry }) {
  const { t } = useTranslation();
  const ruleText = useRuleText();
  return (
    <Line icon={{ applied: Check, dismissed: X, unconfirmed: CircleHelp }[d.outcome]} title={t(`pages.moderation.suggestion.${d.outcome}`, { action: ruleText(d.rule) })}>
      <span className="block whitespace-pre-wrap text-foreground">{d.reason}</span>
      <UserSentence avatar={d.userAvatar} name={d.createdBy} text={(name) => t('pages.moderation.by', { name, date: formatTempDate(d.createdAt) })} />
    </Line>
  );
}

/** A server group for a time. `caseId`: on its case, where whoever may moderate can take it away early. */
export function GroupLine({ group: g, caseId }: { group: TemporaryGroupEntry; caseId?: number }) {
  const { t } = useTranslation();
  const canModerate = useCanModerate();
  const groupName = useGroupName();
  const [confirm, setConfirm] = useState(false);
  const revoke = useModerationAction((c, s, id: number) => moderationApi.revokePunishment(c, s, caseId!, id), (tr, e) => {
    if (!isOpenTempGroupState(e.state)) return tr(`pages.temporaryGroups.ended.${e.state}`);
    // TeamSpeak refused; the manager keeps trying
    toast.warning(tr('pages.temporaryGroups.revokeRetrying', { reason: e.error ? tempNoteText(e.error, tr) : '' }));
    return undefined;
  });
  const open = isOpenTempGroupState(g.state);
  return (
    <Line icon={ShieldMinus} title={t('pages.moderation.group', { name: groupName(g.sgid) })} badge={<TempStateBadge state={g.state} />}
      action={open && caseId !== undefined && canModerate && (
        <Button size="sm" variant="outline" className="h-7 shrink-0 text-xs text-destructive hover:text-destructive" onClick={() => setConfirm(true)}><UserMinus className="mr-1 h-3 w-3" aria-hidden />{t('pages.temporaryGroups.revokeNow')}</Button>
      )}>
      <UserSentence avatar={g.userAvatar} name={g.grantedBy} text={(name) => t('pages.moderation.by', { name, date: formatTempDate(g.grantedAt) })} />
      {' · '}{g.endedAt ? t('pages.moderation.ended', { date: formatTempDate(g.endedAt) }) : t('pages.temporaryGroups.until', { date: formatTempDate(g.expiresAt) })}
      {g.error && <span className="block">{tempNoteText(g.error, t)}</span>}
      <ConfirmDialog open={confirm} onOpenChange={setConfirm} title={t('pages.temporaryGroups.revokeTitle')} destructive loading={revoke.isPending}
        description={t('pages.temporaryGroups.revokeDescription', { name: g.clientNickname || `#${g.cldbid}`, group: groupName(g.sgid) })} confirmLabel={t('pages.temporaryGroups.revokeNow')}
        onConfirm={() => revoke.mutate(g.id, { onSettled: () => setConfirm(false) })} />
    </Line>
  );
}
