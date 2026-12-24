import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, Award, Plus, Trash2 } from 'lucide-react';
import {
  RANK_ERROR_CODES, RANK_LIMITS, rankSettingsProblem,
  type RankFlowImportPreview, type RankSettings, type RankSystemView,
} from '@ts6/common';
import { rankSystemApi } from '@/api/rank-system.api';
import { useServerStore } from '@/stores/server.store';
import { errorReason } from '@/lib/ts-errors';
import { formatTempDate } from '@/components/temporary-groups/TemporaryGroups';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { EmptyState } from '@/components/shared/EmptyState';
import { PageLoader } from '@/components/shared/LoadingSpinner';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { RankingCard } from '@/components/rank-system/RankingCard';
import { BonusSettings } from '@/components/rank-system/BonusSettings';

type Group = { sgid: number; name: string };
const hoursText = (h: number) => (Math.round(h * 10) / 10).toLocaleString(undefined, { maximumFractionDigits: 1 });

/** The rank system of the selected virtual server (roadmap #38/#39): its settings and the takeover of old rank flows. */
export default function RankSystem() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const viewQ = useQuery({ queryKey: ['rank-system', c, s], queryFn: () => rankSystemApi.view(c!, s!), enabled: !!c && !!s, refetchInterval: 15_000, staleTime: 0 });
  const [draft, setDraft] = useState<{ enabled: boolean; settings: RankSettings } | null>(null);
  const [importOpen, setImportOpen] = useState(false);

  // A new server or a saved answer resets the form.
  const data = viewQ.data;
  useEffect(() => { setDraft(null); }, [c, s]);
  const form = draft ?? (data ? { enabled: data.enabled, settings: data.settings } : null);
  const errorText = (err: unknown) => {
    const code = (err as any)?.response?.data?.code;
    if (code === RANK_ERROR_CODES.oldFlowsActive) return t('pages.ranks.errors.oldFlowsActive');
    if (code === RANK_ERROR_CODES.badTierGroup) return t('pages.ranks.errors.badTierGroup', { reason: t(`pages.ranks.blockReasons.${(err as any).response.data.details}`) });
    return errorReason(err, t);
  };
  const save = useMutation({
    mutationFn: () => rankSystemApi.save(c!, s!, form!),
    onSuccess: (v) => { qc.setQueryData(['rank-system', c, s], v); setDraft(null); toast.success(t('pages.ranks.saved')); },
    onError: (err) => toast.error(errorText(err)),
  });

  if (!c || !s) return <EmptyState icon={Award} title={t('pages.noServerSelected')} />;
  if (viewQ.isLoading) return <PageLoader />;
  if (viewQ.isError || !data || !form) {
    return (
      <EmptyState icon={Award} title={t('pages.ranks.loadError')} description={errorReason(viewQ.error, t)}>
        <Button variant="outline" onClick={() => viewQ.refetch()}>{t('pages.ranks.retry')}</Button>
      </EmptyState>
    );
  }

  const set = (patch: Partial<RankSettings>) => setDraft({ ...form, settings: { ...form.settings, ...patch } });
  const st = form.settings;
  const problem = rankSettingsProblem(st);
  const runningFlows = data.oldFlows.filter((f) => f.enabled);
  const dirty = draft !== null;
  const groupName = (id: number) => data.groups.find((g) => g.sgid === id)?.name ?? t('pages.ranks.unknownGroup', { id });
  // A tier group can be neither excluded nor carry a factor (rankSettingsProblem), so the pickers leave those out.
  const tierGroups = data.groups.filter((g) => !data.blockedGroupIds.includes(g.sgid) && !st.excludeGroupIds.includes(g.sgid) && !st.multipliers.some((m) => m.groupId === g.sgid));
  const multiplierGroups = data.groups.filter((g) => !st.tiers.some((x) => x.groupId === g.sgid));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">{t('nav.items.rankSystem')}</h1>
        <Badge variant={data.enabled ? 'success' : 'secondary'}>{t(data.enabled ? 'pages.ranks.on' : 'pages.ranks.off')}</Badge>
      </div>

      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base">{t('pages.ranks.statusTitle')}</CardTitle></CardHeader>
        <CardContent className="space-y-2 text-sm">
          <p>{t('pages.ranks.intro')}</p>
          <p className="text-muted-foreground">{t('pages.ranks.onlyWhileRunning')}</p>
          {data.enabled && (
            <p className="text-muted-foreground">
              {t('pages.ranks.members', { count: data.status.members })}
              {data.status.lastTickAt && <>{' · '}{t('pages.ranks.lastTick', { time: formatTempDate(data.status.lastTickAt) })}</>}
            </p>
          )}
          {data.status.lastError && (
            <Alert>{t('pages.ranks.lastError', { time: formatTempDate(data.status.lastError.at), note: data.status.lastError.note })}</Alert>
          )}
          {data.status.groupErrors.map((e) => (
            <Alert key={e.groupId}>{t('pages.ranks.groupError', { group: groupName(e.groupId), note: e.note })}</Alert>
          ))}
        </CardContent>
      </Card>

      <RankingCard configId={c} sid={s} view={data} />

      {data.oldFlows.length > 0 && (
        <Card>
          <CardHeader className="pb-3"><CardTitle className="text-base">{t('pages.ranks.oldFlows.title')}</CardTitle></CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p className="text-muted-foreground">{t('pages.ranks.oldFlows.intro')}</p>
            <ul className="divide-y divide-border">
              {data.oldFlows.map((f) => (
                <li key={f.id} className="flex flex-wrap items-center gap-2 py-1.5">
                  <span className="font-medium">{f.name}</span>
                  <Badge variant={f.enabled ? 'warning' : 'outline'}>{t(f.enabled ? 'pages.ranks.oldFlows.running' : 'pages.ranks.oldFlows.stopped')}</Badge>
                  <span className="text-muted-foreground">
                    {f.mode === 'firstConnectionAge' ? t('pages.ranks.oldFlows.nothingToTake') : t('pages.ranks.oldFlows.clients', { count: f.clients })}
                  </span>
                </li>
              ))}
            </ul>
            <Button variant="outline" size="sm" onClick={() => setImportOpen(true)}>{t('pages.ranks.oldFlows.button')}</Button>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base">{t('pages.ranks.settingsTitle')}</CardTitle></CardHeader>
        <CardContent className="space-y-6 text-sm">
          <div className="space-y-1">
            <div className="flex items-center gap-3">
              <Switch id="rank-enabled" checked={form.enabled} onCheckedChange={(v) => setDraft({ ...form, enabled: v })} />
              <Label htmlFor="rank-enabled">{t('pages.ranks.enabled')}</Label>
            </div>
            {form.enabled && runningFlows.length > 0 && <Alert>{t('pages.ranks.errors.oldFlowsActive')}</Alert>}
          </div>

          <section className="space-y-2" aria-labelledby="rank-tiers">
            <h2 id="rank-tiers" className="font-medium">{t('pages.ranks.tiers.title')}</h2>
            <p className="text-muted-foreground">{t('pages.ranks.tiers.hint')}</p>
            {st.tiers.map((tier, i) => (
              <div key={i} className="flex flex-wrap items-end gap-2">
                <div className="w-28">
                  <Label htmlFor={`tier-h-${i}`} className="text-xs">{t('pages.ranks.tiers.hours')}</Label>
                  <Input id={`tier-h-${i}`} type="number" min={0} step="any" value={Number.isFinite(tier.hours) ? tier.hours : ''}
                    onChange={(e) => set({ tiers: st.tiers.map((x, j) => (j === i ? { ...x, hours: e.target.value === '' ? Number.NaN : Number(e.target.value) } : x)) })} />
                </div>
                <GroupSelect id={`tier-g-${i}`} label={t('pages.ranks.tiers.group')} groups={tierGroups} value={tier.groupId} unknown={groupName}
                  onChange={(g) => set({ tiers: st.tiers.map((x, j) => (j === i ? { ...x, groupId: g } : x)) })} />
                <Button variant="ghost" size="icon" aria-label={t('pages.ranks.remove')} onClick={() => set({ tiers: st.tiers.filter((_, j) => j !== i) })}>
                  <Trash2 className="h-4 w-4" aria-hidden />
                </Button>
              </div>
            ))}
            {st.tiers.length < RANK_LIMITS.tiersMax && (
              <Button variant="outline" size="sm" onClick={() => set({ tiers: [...st.tiers, { hours: (st.tiers[st.tiers.length - 1]?.hours ?? 0) + 10, groupId: 0 }] })}>
                <Plus className="mr-1.5 h-4 w-4" aria-hidden />{t('pages.ranks.tiers.add')}
              </Button>
            )}
            <Toggle id="rank-remove-lower" checked={st.removeLowerTiers} onChange={(v) => set({ removeLowerTiers: v })} label={t('pages.ranks.removeLowerTiers')} hint={t('pages.ranks.removeLowerTiersHint')} />
          </section>

          <section className="space-y-2" aria-labelledby="rank-active">
            <h2 id="rank-active" className="font-medium">{t('pages.ranks.active.title')}</h2>
            <p className="text-muted-foreground">{t('pages.ranks.active.hint')}</p>
            <Toggle id="rank-idle" checked={st.idleLimitMin > 0} onChange={(v) => set({ idleLimitMin: v ? 30 : 0 })} label={t('pages.ranks.active.idle')} hint={t('pages.ranks.active.idleHint')} />
            {st.idleLimitMin > 0 && (
              <NumberField id="rank-idle-min" label={t('pages.ranks.active.idleMinutes')} value={st.idleLimitMin} min={1} max={RANK_LIMITS.idleLimitMin[1]} onChange={(n) => set({ idleLimitMin: n })} />
            )}
            <Toggle id="rank-muted" checked={!st.countMuted} onChange={(v) => set({ countMuted: !v })} label={t('pages.ranks.active.muted')} />
            <Toggle id="rank-away" checked={!st.countAway} onChange={(v) => set({ countAway: !v })} label={t('pages.ranks.active.away')} />
            <NumberField id="rank-interval" label={t('pages.ranks.active.interval')} value={st.intervalSec} min={RANK_LIMITS.intervalSec[0]} max={RANK_LIMITS.intervalSec[1]} onChange={(n) => set({ intervalSec: n })} />
          </section>

          <section className="space-y-2" aria-labelledby="rank-mult">
            <h2 id="rank-mult" className="font-medium">{t('pages.ranks.multipliers.title')}</h2>
            <p className="text-muted-foreground">{t('pages.ranks.multipliers.hint')}</p>
            {st.multipliers.map((m, i) => (
              <div key={i} className="flex flex-wrap items-end gap-2">
                <GroupSelect id={`mult-g-${i}`} label={t('pages.ranks.tiers.group')} groups={multiplierGroups} value={m.groupId} unknown={groupName}
                  onChange={(g) => set({ multipliers: st.multipliers.map((x, j) => (j === i ? { ...x, groupId: g } : x)) })} />
                <div className="w-24">
                  <Label htmlFor={`mult-f-${i}`} className="text-xs">{t('pages.ranks.multipliers.factor')}</Label>
                  <Input id={`mult-f-${i}`} type="number" min={RANK_LIMITS.factor[0]} max={RANK_LIMITS.factor[1]} step="0.1" value={Number.isFinite(m.factor) ? m.factor : ''}
                    onChange={(e) => set({ multipliers: st.multipliers.map((x, j) => (j === i ? { ...x, factor: e.target.value === '' ? Number.NaN : Number(e.target.value) } : x)) })} />
                </div>
                <Button variant="ghost" size="icon" aria-label={t('pages.ranks.remove')} onClick={() => set({ multipliers: st.multipliers.filter((_, j) => j !== i) })}>
                  <Trash2 className="h-4 w-4" aria-hidden />
                </Button>
              </div>
            ))}
            <Button variant="outline" size="sm" onClick={() => set({ multipliers: [...st.multipliers, { groupId: 0, factor: 2 }] })}>
              <Plus className="mr-1.5 h-4 w-4" aria-hidden />{t('pages.ranks.multipliers.add')}
            </Button>
          </section>

          <section className="space-y-2" aria-labelledby="rank-exclude">
            <h2 id="rank-exclude" className="font-medium">{t('pages.ranks.exclude.title')}</h2>
            <p className="text-muted-foreground">{t('pages.ranks.exclude.hint')}</p>
            <div role="group" aria-labelledby="rank-exclude" className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {[...data.groups, ...st.excludeGroupIds.filter((id) => !data.groups.some((g) => g.sgid === id)).map((id) => ({ sgid: id, name: groupName(id) }))].map((g) => (
                <label key={g.sgid} className="flex min-w-0 items-center gap-2">
                  <Checkbox checked={st.excludeGroupIds.includes(g.sgid)}
                    onCheckedChange={(v) => set({ excludeGroupIds: v === true ? [...st.excludeGroupIds, g.sgid] : st.excludeGroupIds.filter((x) => x !== g.sgid) })} />
                  <span className="truncate">{g.name}</span>
                </label>
              ))}
            </div>
          </section>

          <section className="space-y-2" aria-labelledby="rank-decay">
            <h2 id="rank-decay" className="font-medium">{t('pages.ranks.decay.title')}</h2>
            <Toggle id="rank-decay-on" checked={st.decayDays > 0} onChange={(v) => set({ decayDays: v ? 30 : 0 })} label={t('pages.ranks.decay.switch')} hint={t('pages.ranks.decay.hint')} />
            {st.decayDays > 0 && (
              <NumberField id="rank-decay-days" label={t('pages.ranks.decay.days')} value={st.decayDays} min={1} max={RANK_LIMITS.decayDays[1]} onChange={(n) => set({ decayDays: n })} />
            )}
          </section>

          <BonusSettings st={st} set={set} channels={data.channels} />

          {problem && dirty && <p role="alert" className="text-destructive">{t('pages.ranks.invalid')}</p>}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => save.mutate()} disabled={!dirty || !!problem || save.isPending}>{t('pages.ranks.save')}</Button>
            {dirty && <Button variant="outline" onClick={() => setDraft(null)} disabled={save.isPending}>{t('pages.ranks.cancel')}</Button>}
          </div>
        </CardContent>
      </Card>

      {importOpen && <ImportDialog view={data} onClose={() => setImportOpen(false)} onDone={() => qc.invalidateQueries({ queryKey: ['rank-system', c, s] })} />}
    </div>
  );
}

function Alert({ children }: { children: React.ReactNode }) {
  return (
    <div role="alert" className="flex gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden />
      <p>{children}</p>
    </div>
  );
}

function Toggle({ id, checked, onChange, label, hint }: { id: string; checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <div className="flex items-start gap-3">
      <Switch id={id} checked={checked} onCheckedChange={onChange} aria-describedby={hint ? `${id}-hint` : undefined} />
      <div>
        <Label htmlFor={id}>{label}</Label>
        {hint && <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p>}
      </div>
    </div>
  );
}

function NumberField({ id, label, value, min, max, onChange }: { id: string; label: string; value: number; min: number; max: number; onChange: (n: number) => void }) {
  return (
    <div className="w-48">
      <Label htmlFor={id} className="text-xs">{label}</Label>
      <Input id={id} type="number" min={min} max={max} step={1} value={Number.isFinite(value) ? value : ''} onChange={(e) => onChange(e.target.value === '' ? Number.NaN : Number(e.target.value))} />
    </div>
  );
}

function GroupSelect({ id, label, groups, value, unknown, onChange }: { id: string; label: string; groups: Group[]; value: number; unknown: (id: number) => string; onChange: (g: number) => void }) {
  const { t } = useTranslation();
  const known = groups.some((g) => g.sgid === value);
  return (
    <div className="w-56 max-w-full">
      <Label htmlFor={id} className="text-xs">{label}</Label>
      <Select value={value ? String(value) : undefined} onValueChange={(v) => onChange(Number(v))}>
        <SelectTrigger id={id}><SelectValue placeholder={t('pages.ranks.pickGroup')} /></SelectTrigger>
        <SelectContent>
          {!known && value > 0 && <SelectItem value={String(value)}>{unknown(value)}</SelectItem>}
          {groups.map((g) => <SelectItem key={g.sgid} value={String(g.sgid)}>{g.name}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  );
}

function ImportDialog({ view, onClose, onDone }: { view: RankSystemView; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const previewQ = useQuery({ queryKey: ['rank-import', c, s], queryFn: () => rankSystemApi.importPreview(c!, s!), staleTime: 0 });
  const run = useMutation({
    mutationFn: () => rankSystemApi.importRun(c!, s!),
    onSuccess: (r) => { toast.success(t('pages.ranks.import.done', { count: r.changed, flows: r.flowsDisabled })); onDone(); onClose(); },
    onError: (err) => toast.error(errorReason(err, t)),
  });
  const p: RankFlowImportPreview | undefined = previewQ.data;
  const running = view.oldFlows.filter((f) => f.enabled).length;
  return (
    <ConfirmDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t('pages.ranks.import.title')}
      description={t('pages.ranks.import.description')}
      confirmLabel={t('pages.ranks.import.confirm')}
      loading={run.isPending}
      confirmDisabled={!p}
      onConfirm={() => run.mutate()}
    >
      <div className="space-y-2 text-sm">
        {previewQ.isLoading && <p className="text-muted-foreground">{t('pages.ranks.import.loading')}</p>}
        {previewQ.isError && <p className="text-destructive">{errorReason(previewQ.error, t)}</p>}
        {p && (
          <>
            <p>{t('pages.ranks.import.summary', { changes: p.changes, total: p.total })}</p>
            {running > 0 && <p>{t('pages.ranks.import.flowsOff', { count: running })}</p>}
            <p className="text-muted-foreground">{t('pages.ranks.import.notes')}</p>
            {p.rows.length > 0 && (
              <div className="max-h-60 overflow-auto">
                <table className="w-full text-sm">
                  <caption className="sr-only">{t('pages.ranks.import.title')}</caption>
                  <thead>
                    <tr className="text-left text-xs text-muted-foreground">
                      <th className="font-normal">{t('pages.ranks.import.client')}</th>
                      <th className="pl-2 font-normal">{t('pages.ranks.import.old')}</th>
                      <th className="pl-2 font-normal">{t('pages.ranks.import.current')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.rows.map((r) => (
                      <tr key={r.cldbid} className="border-t border-border">
                        <td className="py-1 tabular-nums">#{r.cldbid}{r.inSeveralFlows && <span className="ml-1 text-xs text-muted-foreground">{t('pages.ranks.import.several')}</span>}</td>
                        <td className="pl-2 tabular-nums">{hoursText(r.hours)} h</td>
                        <td className="pl-2 tabular-nums">{r.currentHours === null ? '–' : `${hoursText(r.currentHours)} h`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {p.total > p.rows.length && <p className="text-xs text-muted-foreground">{t('pages.ranks.import.more', { count: p.total - p.rows.length })}</p>}
              </div>
            )}
          </>
        )}
      </div>
    </ConfirmDialog>
  );
}
