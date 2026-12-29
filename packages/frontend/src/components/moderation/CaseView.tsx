import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import { MODERATION_LIMITS } from '@ts6/common';
import { ArrowLeft, CheckCircle2, Pencil, RotateCcw, ShieldMinus, TriangleAlert } from 'lucide-react';
import { moderationApi } from '@/api/moderation.api';
import { useCanModerate, useModerationAction, moderationErrorText, useModerationCase, useModerationFile, usePunishmentGroups } from '@/hooks/use-moderation';
import { useAuthStore } from '@/stores/auth.store';
import { formatTempDate } from '@/components/temporary-groups/TemporaryGroups';
import { PageLoader } from '@/components/shared/LoadingSpinner';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { AssigneeSelect, PunishDialog, TextDialog, WarnDialog } from './dialogs';
import { ActionLine, CaseSourceBadge, CaseStatusBadge, DeleteButton, fileLink, GroupLine, NotesCard, SectionCard, WarningsCard } from './parts';
import { SuggestionCard } from './Suggestion';

export function BackToCases() {
  const { t } = useTranslation();
  return <Link to="/moderation" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="h-4 w-4" aria-hidden />{t('pages.moderation.allCases')}</Link>;
}

export function CaseView({ id }: { id: number }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const canModerate = useCanModerate();
  const isAdmin = useAuthStore((s) => s.isAdmin());
  const { data: k, error, isLoading } = useModerationCase(id);
  const groupsQ = usePunishmentGroups();
  // The client's file knows what the rules suggest, and whether the client is protected: only an admin may warn or punish those.
  const file = useModerationFile(k?.clientUid ?? '', !!k && canModerate).data;
  // As the backend writes it into the message: the client may have renamed since the case was opened.
  const name = file?.profile?.nickname || k?.clientNickname || '';
  const isProtected = !isAdmin && !!file?.protected;
  const [dialog, setDialog] = useState<'warn' | 'punish' | 'close' | 'rename' | null>(null);
  const shut = () => setDialog(null);
  const update = useModerationAction((c, s, body: { title?: string; assigneeUserId?: number | null }) => moderationApi.updateCase(c, s, id, body), (tr) => tr('pages.moderation.toasts.saved'));
  const close = useModerationAction((c, s, note: string) => moderationApi.closeCase(c, s, id, note), (tr) => tr('pages.moderation.toasts.closed', { id }));
  const reopen = useModerationAction((c, s, _: void) => moderationApi.reopenCase(c, s, id), (tr) => tr('pages.moderation.toasts.reopened', { id }));
  const remove = useModerationAction((c, s, _: void) => moderationApi.deleteCase(c, s, id), (tr) => tr('pages.moderation.toasts.deleted'));

  if (isLoading) return <PageLoader />;
  // Deleted in the meantime: what is still in memory must not look as if it were there.
  if (!k || (error as any)?.response?.status === 404) return <div className="space-y-5"><BackToCases /><p role="alert" className="text-sm text-destructive">{moderationErrorText(error, t)}</p></div>;
  const open = k.status === 'open';

  return (
    <div className="space-y-5">
      <BackToCases />
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="min-w-0 break-words text-xl font-semibold"><span className="font-mono-data text-base text-muted-foreground">#{k.id}</span> {k.title}</h1>
          {canModerate && <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={t('pages.moderation.rename')} title={t('pages.moderation.rename')} onClick={() => setDialog('rename')}><Pencil className="h-3.5 w-3.5" aria-hidden /></Button>}
          <CaseStatusBadge status={k.status} />
          <CaseSourceBadge source={k.source} />
        </div>
        <p className="break-words text-sm text-muted-foreground">
          {t('pages.moderation.about')} <Link to={fileLink(k.clientUid)} className="font-medium text-foreground underline underline-offset-2">{k.clientNickname || k.clientUid}</Link>
          {' · '}{t('pages.moderation.openedBy', { name: k.createdBy, date: formatTempDate(k.createdAt) })}
          {k.closedAt && <> · {t('pages.moderation.closedBy', { name: k.closedBy, date: formatTempDate(k.closedAt) })}</>}
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="w-full space-y-1 sm:w-auto">
          <Label htmlFor="moderation-assignee" className="text-xs">{t('pages.moderation.assignee')}</Label>
          {canModerate
            ? <AssigneeSelect id="moderation-assignee" value={k.assigneeUserId} current={k.assignee} disabled={update.isPending} onChange={(assigneeUserId) => update.mutate({ assigneeUserId })} />
            : <p className="text-sm">{k.assignee ?? t('pages.moderation.nobody')}</p>}
        </div>
        {canModerate && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={isProtected} onClick={() => setDialog('warn')}><TriangleAlert className="mr-1.5 h-4 w-4" aria-hidden />{t('pages.moderation.warnings.warn')}</Button>
            {(groupsQ.isError || !!groupsQ.data?.length) && <Button size="sm" variant="outline" disabled={isProtected} onClick={() => setDialog('punish')}><ShieldMinus className="mr-1.5 h-4 w-4" aria-hidden />{t('pages.moderation.punishments.button')}</Button>}
            {open
              ? <Button size="sm" onClick={() => setDialog('close')}><CheckCircle2 className="mr-1.5 h-4 w-4" aria-hidden />{t('pages.moderation.close')}</Button>
              : <Button size="sm" variant="outline" disabled={reopen.isPending} onClick={() => reopen.mutate()}><RotateCcw className="mr-1.5 h-4 w-4" aria-hidden />{t('pages.moderation.reopen')}</Button>}
            {isAdmin && (
              <DeleteButton label={t('pages.moderation.deleteCase')} title={t('pages.moderation.deleteCaseTitle', { id })} description={t('pages.moderation.deleteCaseDescription')}
                busy={remove.isPending} onConfirm={(done) => remove.mutate(undefined, { onSuccess: () => navigate('/moderation', { replace: true }), onError: done })} />
            )}
          </div>
        )}
      </div>

      {file && <SuggestionCard file={file} />}
      {isProtected && <p className="text-xs text-muted-foreground">{t('pages.moderation.protectedHint')}</p>}

      {k.closingNote && <SectionCard title={t('pages.moderation.closingNote')}><p className="whitespace-pre-wrap break-words">{k.closingNote}</p></SectionCard>}
      {k.reports.length > 0 && (
        <SectionCard title={t('pages.moderation.reports')} count={k.reports.length}>
          <ul className="divide-y divide-border">
            {k.reports.map((r) => (
              <li key={r.id} className="py-2.5">
                <p className="whitespace-pre-wrap break-words">{r.text}</p>
                <p className="text-xs text-muted-foreground">
                  {t(`pages.moderation.sources.${r.source}`)} · {t('pages.moderation.by', { name: r.reporterName, date: formatTempDate(r.reportedAt) })}
                  {r.reporterUid && <> · <Link to={fileLink(r.reporterUid)} className="underline-offset-2 hover:underline">{t('pages.moderation.file')}</Link></>}
                </p>
              </li>
            ))}
          </ul>
        </SectionCard>
      )}
      <div className="grid items-start gap-5 lg:grid-cols-2 [&>*]:min-w-0">
        <NotesCard notes={k.notes} to={{ caseId: id }} />
        <div className="space-y-5">
          <WarningsCard warnings={k.warnings} />
          {k.punishments.length > 0 && <SectionCard title={t('pages.moderation.punishments.title')} count={k.punishments.length}><ul className="divide-y divide-border">{k.punishments.map((g) => <GroupLine key={g.id} group={g} caseId={id} />)}</ul></SectionCard>}
          <SectionCard title={t('pages.moderation.kicksAndBans')} count={k.actions.length}>
            {k.actions.length === 0 ? <p className="text-muted-foreground">{t('pages.moderation.noKicksAndBans')}</p> : <ul className="divide-y divide-border">{k.actions.map((a) => <ActionLine key={a.id} action={a} />)}</ul>}
          </SectionCard>
        </div>
      </div>

      {dialog === 'warn' && <WarnDialog uid={k.clientUid} name={name} caseId={id} onClose={shut} />}
      {dialog === 'punish' && <PunishDialog caseId={id} name={name} onClose={shut} />}
      {dialog === 'close' && (
        <TextDialog title={t('pages.moderation.closeTitle', { id })} description={[t('pages.moderation.closeHint'), k.reports.some((r) => r.source === 'complaint') && t('pages.moderation.closeComplaints')].filter(Boolean).join(' ')} label={t('pages.moderation.closingNoteOptional')} max={MODERATION_LIMITS.closingNoteMax}
          confirmLabel={t('pages.moderation.close')} busy={close.isPending} onClose={shut} onConfirm={(note) => close.mutate(note, { onSuccess: shut })} />
      )}
      {dialog === 'rename' && (
        <TextDialog title={t('pages.moderation.rename')} label={t('pages.moderation.caseTitle')} max={MODERATION_LIMITS.titleMax} required singleLine initial={k.title}
          confirmLabel={t('common.save')} busy={update.isPending} onClose={shut} onConfirm={(title) => update.mutate({ title }, { onSuccess: shut })} />
      )}
    </div>
  );
}
