import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import { isWarningActive } from '@ts6/common';
import { Copy, FolderPlus, TriangleAlert } from 'lucide-react';
import { moderationApi } from '@/api/moderation.api';
import { useCanModerate, useModerationAction, useModerationFile } from '@/hooks/use-moderation';
import { useAuthStore } from '@/stores/auth.store';
import { copy } from '@/lib/copy';
import { timelineOf } from '@/lib/moderation-timeline';
import { formatTempDate } from '@/components/temporary-groups/TemporaryGroups';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { BackToCases } from './CaseView';
import { NewCaseDialog, WarnDialog } from './dialogs';
import { ActionLine, CaseLine, CaseList, DeleteButton, DecisionLine, GroupLine, NotesCard, SectionCard, WarningLine, WarningsCard } from './parts';
import { SuggestionCard } from './Suggestion';

/** The history lines shown before "show all". */
const FIRST_LINES = 25;

/** Everything the manager holds about one client on this virtual server. */
export function FileView({ uid }: { uid: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const canModerate = useCanModerate();
  const isAdmin = useAuthStore((s) => s.isAdmin());
  const { data: file, error, isLoading } = useModerationFile(uid);
  const [dialog, setDialog] = useState<'case' | 'warn' | null>(null);
  const [withMoves, setWithMoves] = useState(true);
  const [all, setAll] = useState(false);
  const remove = useModerationAction((c, s, _: void) => moderationApi.deleteFile(c, s, uid), (tr) => tr('pages.moderation.toasts.deleted'));
  const lines = useMemo(() => (file ? timelineOf(file, withMoves) : []), [file, withMoves]);

  if (isLoading) return <PageLoader />;
  if (!file) return <div className="space-y-5"><BackToCases /><LoadError error={error} /></div>;
  const name = file.profile?.nickname || file.lastKnownNickname;
  const active = file.warnings.filter((w) => isWarningActive(w)).length;
  const moves = file.actions.filter((a) => a.kind === 'move').length;
  // Without an entry in the client database the backend refuses new cases, warnings and notes.
  const known = file.profile !== null;
  const mayPunish = known && (!file.protected || isAdmin);

  return (
    <div className="space-y-5">
      <BackToCases />
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="min-w-0 break-words text-xl font-semibold">{name || t('pages.moderation.unnamed')}</h1>
          {file.profile && <Badge variant={file.profile.online ? 'success' : 'secondary'}>{t(file.profile.online ? 'common.online' : 'common.offline')}</Badge>}
          {active > 0 && <Badge variant="warning">{t('pages.moderation.activeWarnings', { count: active })}</Badge>}
          {file.protected && <Badge variant="outline" title={t('pages.moderation.protectedHint')}>{t('pages.moderation.protected')}</Badge>}
        </div>
        <p className="flex items-start gap-1 text-xs text-muted-foreground">
          <span className="break-all font-mono-data">{file.uid}</span>
          <Button variant="ghost" size="icon" className="h-5 w-5 shrink-0" onClick={() => copy(file.uid)} aria-label={t('common.copy')}><Copy className="h-3 w-3" aria-hidden /></Button>
        </p>
        {file.profile?.lastConnected && <p className="text-xs text-muted-foreground">{t('pages.moderation.lastConnected', { date: formatTempDate(file.profile.lastConnected) })}</p>}
        {file.profileMissing && <p role="status" className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">{t(`pages.moderation.profileMissing.${file.profileMissing}`)}</p>}
        {file.protected && !isAdmin && <p className="text-xs text-muted-foreground">{t('pages.moderation.protectedHint')}</p>}
      </div>

      {canModerate && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => setDialog('case')} disabled={!known}><FolderPlus className="mr-1.5 h-4 w-4" aria-hidden />{t('pages.moderation.newCase')}</Button>
          <Button size="sm" variant="outline" onClick={() => setDialog('warn')} disabled={!mayPunish}><TriangleAlert className="mr-1.5 h-4 w-4" aria-hidden />{t('pages.moderation.warnings.warn')}</Button>
          {isAdmin && (
            <DeleteButton label={t('pages.moderation.deleteFile')} title={t('pages.moderation.deleteFileTitle', { name: name || uid })} description={t('pages.moderation.deleteFileDescription')}
              busy={remove.isPending} onConfirm={(done) => remove.mutate(undefined, { onSuccess: () => navigate('/moderation', { replace: true }), onError: done })} />
          )}
        </div>
      )}

      <SuggestionCard file={file} />

      <div className="grid items-start gap-5 lg:grid-cols-2 [&>*]:min-w-0">
        <div className="space-y-5">
          <SectionCard title={t('pages.moderation.cases')} count={file.cases.length}>
            {file.cases.length === 0 ? <p className="text-muted-foreground">{t('pages.moderation.noCases')}</p> : <CaseList cases={file.cases} />}
          </SectionCard>
          <WarningsCard warnings={file.warnings} withCase />
          <NotesCard notes={file.notes} to={{ uid }} withCase closed={!known} />
        </div>
        <SectionCard title={t('pages.moderation.history.title')} action={(
          <div className="flex items-center gap-2">
            <Switch id="moderation-moves" checked={withMoves} onCheckedChange={setWithMoves} />
            <Label htmlFor="moderation-moves" className="text-xs">{t('pages.moderation.history.moves')}</Label>
          </div>
        )}>
          <p className="mb-2 text-xs text-muted-foreground">{t('pages.moderation.history.hint')}</p>
          {lines.length === 0 ? <p className="text-muted-foreground">{t('pages.moderation.history.empty')}</p> : (
            <ul className="divide-y divide-border">
              {(all ? lines : lines.slice(0, FIRST_LINES)).map((e) => (
                e.type === 'action' ? <ActionLine key={e.key} action={e.action} withCase />
                  : e.type === 'warning' ? <WarningLine key={e.key} warning={e.warning} />
                    : e.type === 'group' ? <GroupLine key={e.key} group={e.group} />
                      : e.type === 'decision' ? <DecisionLine key={e.key} decision={e.decision} />
                        : <CaseLine key={e.key} entry={e.entry} />
              ))}
            </ul>
          )}
          {!all && lines.length > FIRST_LINES && <Button size="sm" variant="outline" className="mt-2" onClick={() => setAll(true)}>{t('pages.moderation.history.showAll', { count: lines.length })}</Button>}
          {file.kicksAndBansTotal > file.actions.length - moves && <p className="mt-2 text-xs text-muted-foreground">{t('pages.moderation.history.cut', { shown: file.actions.length - moves, total: file.kicksAndBansTotal })}</p>}
          {withMoves && file.movesTotal > moves && <p className="mt-2 text-xs text-muted-foreground">{t('pages.moderation.history.movesCut', { shown: moves, total: file.movesTotal })}</p>}
        </SectionCard>
      </div>

      {dialog === 'case' && <NewCaseDialog uid={uid} name={name || uid} onClose={() => setDialog(null)} />}
      {dialog === 'warn' && <WarnDialog uid={uid} name={name || uid} onClose={() => setDialog(null)} />}
    </div>
  );
}
