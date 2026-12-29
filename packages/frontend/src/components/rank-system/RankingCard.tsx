import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Pencil, Search } from 'lucide-react';
import { RANK_REASON_MAX, RANK_REASON_MIN, rankAdjustProblem, rankAdjustedSeconds, type RankAdjustBody, type RankMemberEntry, type RankSystemView } from '@ts6/common';
import { rankSystemApi } from '@/api/rank-system.api';
import { errorReason } from '@/lib/ts-errors';
import { formatTempDate } from '@/components/temporary-groups/TemporaryGroups';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { RankDataFile } from './RankDataFile';
import { UserName } from '@/components/shared/UserAvatar';
import { LoadError } from '@/components/shared/LoadingSpinner';

const PAGE_SIZE = 50;
export const hoursText = (h: number) => (Math.round(h * 10) / 10).toLocaleString(undefined, { maximumFractionDigits: 1 });

/** The ranking of the rank system (roadmap #38/#39 stage 2): place, time, tier and progress per client, with a correction. */
export function RankingCard({ configId, sid, view }: { configId: number; sid: number; view: RankSystemView }) {
  const { t } = useTranslation();
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<RankMemberEntry | null>(null);
  const q = useQuery({
    queryKey: ['rank-members', configId, sid, page, search],
    queryFn: () => rankSystemApi.members(configId, sid, { page, pageSize: PAGE_SIZE, search }),
    placeholderData: keepPreviousData,
  });
  const tiers = view.settings.tiers;
  const groupName = (i: number) => view.groups.find((g) => g.sgid === tiers[i]?.groupId)?.name ?? `#${tiers[i]?.groupId}`;
  const pages = Math.max(1, Math.ceil((q.data?.total ?? 0) / PAGE_SIZE));

  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-3">
        <CardTitle className="text-base">{t('pages.ranks.ranking.title')}</CardTitle>
        <RankDataFile configId={configId} sid={sid} />
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <div className="relative max-w-sm">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" aria-hidden />
          <Input className="pl-8" value={search} placeholder={t('pages.ranks.ranking.search')} aria-label={t('pages.ranks.ranking.search')}
            onChange={(e) => { setSearch(e.target.value); setPage(0); }} />
        </div>
        {q.isError && <p className="text-destructive">{errorReason(q.error, t)}</p>}
        {q.data && q.data.rows.length === 0 && <p className="text-muted-foreground">{t(search ? 'pages.ranks.ranking.noMatch' : 'pages.ranks.ranking.empty')}</p>}
        {q.data && q.data.rows.length > 0 && (
          <div className="relative overflow-x-auto">
            <table className="w-full min-w-[36rem] text-sm">
              <caption className="sr-only">{t('pages.ranks.ranking.title')}</caption>
              <thead>
                <tr className="text-left text-xs text-muted-foreground">
                  <th className="w-10 font-normal">{t('pages.ranks.ranking.place')}</th>
                  <th className="font-normal">{t('pages.ranks.ranking.client')}</th>
                  <th className="pl-2 font-normal">{t('pages.ranks.ranking.hours')}</th>
                  <th className="pl-2 font-normal">{t('pages.ranks.ranking.tier')}</th>
                  <th className="w-40 pl-2 font-normal">{t('pages.ranks.ranking.progress')}</th>
                  <th className="pl-2 font-normal">{t('pages.ranks.ranking.lastActive')}</th>
                  <th className="pl-2 font-normal"><span className="sr-only">{t('pages.ranks.ranking.correct')}</span></th>
                </tr>
              </thead>
              <tbody>
                {q.data.rows.map((m) => (
                  <tr key={m.cldbid} className="border-t border-border">
                    <td className="py-1.5 tabular-nums">{m.place}</td>
                    <td className="max-w-[12rem] truncate" title={m.uid ?? undefined}>{m.nickname || `#${m.cldbid}`}</td>
                    <td className="pl-2 tabular-nums" title={t('pages.ranks.ranking.activeHours', { hours: hoursText(m.activeHours) })}>{hoursText(m.hours)} h</td>
                    <td className="pl-2">{m.tier >= 0 ? groupName(m.tier) : '–'}</td>
                    <td className="pl-2">
                      {m.next !== null ? (
                        <div className="space-y-0.5">
                          <Progress value={Math.round(m.share * 100)} aria-label={t('pages.ranks.ranking.progressLabel', { name: groupName(m.next), percent: Math.round(m.share * 100) })} />
                          <p className="text-xs text-muted-foreground">{t('pages.ranks.ranking.toNext', { hours: hoursText(Math.max(0, tiers[m.next].hours - m.hours)), name: groupName(m.next) })}</p>
                        </div>
                      ) : <span className="text-xs text-muted-foreground">{tiers.length ? t('pages.ranks.ranking.top') : '–'}</span>}
                    </td>
                    <td className="pl-2 text-xs text-muted-foreground">{m.lastActiveAt ? formatTempDate(m.lastActiveAt) : '–'}</td>
                    <td className="pl-2 text-right">
                      <Button variant="ghost" size="icon" aria-label={t('pages.ranks.ranking.correctFor', { name: m.nickname || `#${m.cldbid}` })} onClick={() => setEditing(m)}>
                        <Pencil className="h-4 w-4" aria-hidden />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pages > 1 && (
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>{t('pages.ranks.ranking.prev')}</Button>
            <span className="text-muted-foreground">{t('pages.ranks.ranking.pageOf', { page: page + 1, pages })}</span>
            <Button variant="outline" size="sm" disabled={page + 1 >= pages} onClick={() => setPage((p) => p + 1)}>{t('pages.ranks.ranking.next')}</Button>
          </div>
        )}
        {!view.enabled && <p className="text-xs text-muted-foreground">{t('pages.ranks.ranking.offNote')}</p>}
      </CardContent>
      {editing && <AdjustDialog configId={configId} sid={sid} member={editing} onClose={() => setEditing(null)} />}
    </Card>
  );
}

function AdjustDialog({ configId, sid, member, onClose }: { configId: number; sid: number; member: RankMemberEntry; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [mode, setMode] = useState<RankAdjustBody['mode']>('add');
  const [hours, setHours] = useState('');
  const [reason, setReason] = useState('');
  const historyQ = useQuery({ queryKey: ['rank-history', configId, sid, member.cldbid], queryFn: () => rankSystemApi.history(configId, sid, member.cldbid) });
  const body: RankAdjustBody = { mode, hours: hours.trim() === '' ? Number.NaN : Number(hours.replace(',', '.')), reason };
  const problem = rankAdjustProblem(body);
  const after = problem ? null : rankAdjustedSeconds(member.hours * 3600, body) / 3600;
  const save = useMutation({
    mutationFn: () => rankSystemApi.adjust(configId, sid, member.cldbid, body),
    onSuccess: (r) => {
      toast.success(t('pages.ranks.adjust.saved', { name: member.nickname || `#${member.cldbid}`, hours: hoursText(r.member.hours) }));
      if (r.groupError) toast.warning(t('pages.ranks.adjust.groupError', { note: r.groupError }));
      qc.invalidateQueries({ queryKey: ['rank-members', configId, sid] });
      onClose();
    },
    onError: (err) => toast.error(errorReason(err, t)),
  });
  const name = member.nickname || `#${member.cldbid}`;
  return (
    <ConfirmDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t('pages.ranks.adjust.title', { name })}
      description={t('pages.ranks.adjust.description', { hours: hoursText(member.hours) })}
      confirmLabel={t('pages.ranks.adjust.confirm')}
      loading={save.isPending}
      confirmDisabled={!!problem}
      onConfirm={() => save.mutate()}
    >
      <div className="space-y-3 text-sm">
        <div className="flex flex-wrap items-end gap-2">
          <div className="w-56 max-w-full">
            <Label htmlFor="rank-adjust-mode" className="text-xs">{t('pages.ranks.adjust.mode')}</Label>
            <Select value={mode} onValueChange={(v) => setMode(v as RankAdjustBody['mode'])}>
              <SelectTrigger id="rank-adjust-mode"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="add">{t('pages.ranks.adjust.add')}</SelectItem>
                <SelectItem value="set">{t('pages.ranks.adjust.set')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="w-32">
            <Label htmlFor="rank-adjust-hours" className="text-xs">{t('pages.ranks.tiers.hours')}</Label>
            <Input id="rank-adjust-hours" inputMode="decimal" value={hours} onChange={(e) => setHours(e.target.value)} aria-describedby="rank-adjust-hours-hint" />
          </div>
        </div>
        <p id="rank-adjust-hours-hint" className="text-xs text-muted-foreground">{t(mode === 'add' ? 'pages.ranks.adjust.addHint' : 'pages.ranks.adjust.setHint')}</p>
        <div>
          <Label htmlFor="rank-adjust-reason" className="text-xs">{t('pages.ranks.adjust.reason')}</Label>
          <Textarea id="rank-adjust-reason" value={reason} maxLength={RANK_REASON_MAX} rows={2} onChange={(e) => setReason(e.target.value)} aria-describedby="rank-adjust-reason-hint" />
          <p id="rank-adjust-reason-hint" className="text-xs text-muted-foreground">{t('pages.ranks.adjust.reasonHint', { min: RANK_REASON_MIN })}</p>
        </div>
        {after !== null && <p>{t('pages.ranks.adjust.after', { hours: hoursText(after) })}</p>}
        <div>
          <p className="text-xs font-medium">{t('pages.ranks.adjust.history')}</p>
          {historyQ.error && !historyQ.data && <LoadError error={historyQ.error} />}
          {historyQ.data && historyQ.data.length === 0 && <p className="text-xs text-muted-foreground">{t('pages.ranks.adjust.noHistory')}</p>}
          {historyQ.data && historyQ.data.length > 0 && (
            <ul className="max-h-32 space-y-1 overflow-auto text-xs text-muted-foreground">
              {historyQ.data.map((a) => (
                <li key={a.id}>
                  {formatTempDate(a.createdAt)} · {a.deltaHours >= 0 ? '+' : '−'}{hoursText(Math.abs(a.deltaHours))} h · {t(`pages.ranks.adjust.sources.${a.source}`)} · <UserName avatar={a.userAvatar} name={a.username} />{a.reason && <> · {a.reason}</>}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </ConfirmDialog>
  );
}
