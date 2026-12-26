import { useState } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { serversApi } from '@/api/servers.api';
import { settingsApi, type StreamDefaults, type StreamDefaultsResponse, type StreamPreset } from '@/api/settings.api';
import { reportBulk, settledOutcomes } from '@/components/shared/BulkResultDialog';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { useAllServers, useServers } from '@/hooks/use-servers';
import { changedValues, commonValues, STREAM_FIELDS, type StreamDraft } from '@/lib/stream-settings';
import { toastError } from '@/lib/toast-error';
import { errorReason } from '@/lib/ts-errors';
import { useServerStore } from '@/stores/server.store';

const k = 'pages.settings.streaming';

const LABELS: Record<keyof StreamDefaults, string> = {
  preset: `${k}.resolutionLabel`,
  framerate: `${k}.frameRateLabel`,
  bitrate: `${k}.bitrateLabel`,
  volume: `${k}.volumeLabel`,
  idleStopMinutes: `${k}.idleStopLabel`,
  maxVideoMinutes: `${k}.maxVideoLabel`,
  liveAudioEnabled: `${k}.liveAudioLabel`,
  liveVideoEnabled: `${k}.liveVideoLabel`,
  liveMaxMinutes: `${k}.liveMaxLabel`,
  maxStreams: `${k}.maxStreamsLabel`,
};

type NumberField = 'framerate' | 'volume' | 'idleStopMinutes' | 'maxVideoMinutes' | 'liveMaxMinutes' | 'maxStreams';

interface Connection { id: number; name: string }

/** Settings -> Streaming (admin): what the music bots of the connection chosen in the header stream with, or of every one with "All servers". */
export function StreamingTab() {
  const { t } = useTranslation();
  const all = useAllServers();
  const { selectedConfigId } = useServerStore();
  const { data: servers, error } = useServers();
  // Why there is no list stands above the page (ServerListError).
  if (!Array.isArray(servers)) return error ? null : <PageLoader />;
  const targets: Connection[] = servers.filter((c: Connection) => all || c.id === selectedConfigId);
  if (targets.length === 0) return <p className="text-sm text-muted-foreground">{t('pages.settings.serverAccess.noConnections')}</p>;
  // Another scope is another form: what was typed for one connection must not be saved to the next.
  return <StreamingForm key={all ? 'all' : selectedConfigId} targets={targets} />;
}

function StreamingForm({ targets }: { targets: Connection[] }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const queries = useQueries({
    queries: targets.map((c) => ({ queryKey: ['stream-settings', c.id], queryFn: () => serversApi.getStreamSettings(c.id) })),
  });
  const [draft, setDraft] = useState<StreamDraft>({});
  const [confirm, setConfirm] = useState(false);

  const save = useMutation({
    mutationFn: (changes: Partial<StreamDefaults>) => Promise.allSettled(targets.map((c) => serversApi.setStreamSettings(c.id, changes))),
    onSuccess: (results) => {
      setConfirm(false);
      results.forEach((r, i) => { if (r.status === 'fulfilled') qc.setQueryData(['stream-settings', targets[i].id], r.value); });
      // After a failure the input stays, so it can be corrected or sent again.
      if (results.every((r) => r.status === 'fulfilled')) setDraft({});
      const [first] = results;
      if (targets.length === 1 && first.status === 'rejected') toast.error(t(`${k}.streamDefaultsSaveFailed`), { description: errorReason(first.reason, t) });
      else reportBulk(t(`${k}.title`), t(`${k}.streamDefaultsSaved`), settledOutcomes(targets, results, (err) => errorReason(err, t)));
    },
  });

  // Only a first load that failed: a refetch that did not get through must not take the form and its input away.
  const failed = queries.find((q) => q.isLoadingError);
  if (failed) return <p className="text-sm text-destructive">{t(`${k}.loadFailed`)} {errorReason(failed.error, t)}</p>;
  const loaded = queries.map((q) => q.data).filter((d): d is StreamDefaultsResponse => d !== undefined);
  if (loaded.length < targets.length) return <PageLoader />;

  const { builtIn, presets } = loaded[0];
  const common = commonValues(loaded);
  const active: StreamDraft = { ...common, ...draft };
  const changes = changedValues(draft, common);
  const changed = STREAM_FIELDS.filter((f) => f in changes);
  const names = targets.map((c) => c.name).join(', ');
  const shown = (v: StreamDefaults[keyof StreamDefaults] | undefined) => (typeof v === 'boolean' ? t(v ? 'common.on' : 'common.off') : v);
  const set = (values: StreamDraft) => setDraft((d) => ({ ...d, ...values }));

  // Picking a preset carries its frame rate and bitrate along, because the
  // three belong together - a 1080p picture at a 480p bitrate is nobody's
  // intention. Both fields stay editable afterwards.
  const pickPreset = (p: StreamPreset) => set({ preset: p.name, framerate: p.framerate, bitrate: p.bitrate });
  const selected = presets.find((p) => p.name === active.preset);

  const numberField = (field: NumberField, id: string, hint: string, min: number, max: number, className?: string) => (
    <div className="space-y-2">
      <Label className="text-xs" htmlFor={id}>{t(LABELS[field])}</Label>
      <Input
        id={id}
        type="number"
        min={min}
        max={max}
        step={1}
        className={className}
        value={active[field] ?? ''}
        placeholder={common[field] === undefined ? t(`${k}.differs`) : String(common[field])}
        onChange={(e) => set({ [field]: e.target.value === '' ? '' : Number(e.target.value) })}
      />
      <p className="text-[11px] text-muted-foreground">{t(hint)}</p>
    </div>
  );

  const switchField = (field: 'liveAudioEnabled' | 'liveVideoEnabled', id: string, hint: string) => (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Switch id={id} checked={active[field] === true} onCheckedChange={(v) => set({ [field]: v })} />
        <Label className="text-xs" htmlFor={id}>
          {t(LABELS[field])}
          {active[field] === undefined && <span className="ml-1 font-normal text-muted-foreground">({t(`${k}.differs`)})</span>}
        </Label>
      </div>
      <p className="text-[11px] text-muted-foreground">{t(hint)}</p>
    </div>
  );

  return (
    <div className="grid grid-cols-1 items-start gap-4 lounge:gap-x-10 lounge:gap-y-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <Card className="card-hero">
        <CardHeader>
          <CardTitle className="text-sm font-medium">{t(`${k}.title`)}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="max-w-3xl break-words text-xs font-medium" data-testid="stream-scope">
            {t(targets.length > 1 ? `${k}.appliesToAll` : `${k}.appliesTo`, { names })}
          </p>
          <p className="max-w-3xl text-xs text-muted-foreground">
            {t(`${k}.descriptionLead`)} <code className="text-[11px]">!stream &lt;url&gt;</code> {t(`${k}.descriptionUsage`, { names: presets.map((p) => p.name).join(', ') })}
          </p>

          <div className="grid gap-x-8 gap-y-4 lg:grid-cols-2 min-[112rem]:grid-cols-3">
            <div className="space-y-2">
              <Label className="text-xs">{t(LABELS.preset)}</Label>
              <div className="flex gap-2">
                {presets.map((p) => (
                  <Button key={p.name} variant={active.preset === p.name ? 'default' : 'outline'} size="sm" onClick={() => pickPreset(p)}>
                    {p.name}
                  </Button>
                ))}
              </div>
              <p className="text-[11px] text-muted-foreground">
                {selected ? t(`${k}.pixelsSuffix`, { width: selected.width, height: selected.height }) : t(`${k}.differs`)}
              </p>
            </div>

            {numberField('framerate', 'stream-framerate', `${k}.frameRateHint`, 1, 120)}
            <div className="space-y-2">
              <Label className="text-xs" htmlFor="stream-bitrate">{t(LABELS.bitrate)}</Label>
              <Input
                id="stream-bitrate"
                value={active.bitrate ?? ''}
                onChange={(e) => set({ bitrate: e.target.value })}
                placeholder={common.bitrate ?? t(`${k}.differs`)}
              />
              <p className="text-[11px] text-muted-foreground">
                {t(`${k}.bitrateHintPrefix`)} <code className="text-[11px]">6000k</code>.
              </p>
            </div>

            {numberField('volume', 'stream-volume', `${k}.volumeHint`, 0, 100, 'max-w-[8rem]')}
            {numberField('idleStopMinutes', 'stream-idle-stop', `${k}.idleStopHint`, 0, 1440, 'max-w-[8rem]')}
            {numberField('maxVideoMinutes', 'stream-max-video', `${k}.maxVideoHint`, 1, 240, 'max-w-[8rem]')}
            {switchField('liveAudioEnabled', 'stream-live-audio', `${k}.liveAudioHint`)}
            {switchField('liveVideoEnabled', 'stream-live-video', `${k}.liveVideoHint`)}
            {numberField('liveMaxMinutes', 'stream-live-max', `${k}.liveMaxHint`, 0, 1440, 'max-w-[8rem]')}
            {numberField('maxStreams', 'stream-max-streams', `${k}.maxStreamsHint`, 0, 20, 'max-w-[8rem]')}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              disabled={save.isPending || changed.length === 0}
              onClick={() => (targets.length > 1 ? setConfirm(true) : save.mutate(changes))}
            >
              {t('common.save')}
            </Button>
            <Button size="sm" variant="outline" disabled={STREAM_FIELDS.every((f) => active[f] === builtIn[f])} onClick={() => setDraft({ ...builtIn })}>
              {t(`${k}.restoreShippedValues`)}
            </Button>
            {changed.length > 0 && <span className="text-[11px] text-muted-foreground">{t(`${k}.unsavedChanges`)}</span>}
          </div>
        </CardContent>
      </Card>

      <ManagerLimitCard />

      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={t(`${k}.saveAllTitle`)}
        description={t(`${k}.saveAllDescription`, { names })}
        confirmLabel={t('common.save')}
        loading={save.isPending}
        onConfirm={() => save.mutate(changes)}
      >
        <ul className="list-disc space-y-1 pl-5 text-sm">
          {changed.map((f) => <li key={f}>{t(LABELS[f])}: <strong>{shown(changes[f])}</strong></li>)}
        </ul>
      </ConfirmDialog>
    </div>
  );
}

/** How many video streams may run at once: the one setting here that belongs to no server connection. */
function ManagerLimitCard() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data, error } = useQuery({ queryKey: ['video-stream-limit'], queryFn: settingsApi.videoStreamLimit });
  const [typed, setTyped] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: settingsApi.setVideoStreamLimit,
    onSuccess: (saved) => {
      qc.setQueryData(['video-stream-limit'], saved);
      setTyped(null);
      toast.success(t(`${k}.managerLimitSaved`));
    },
    onError: toastError,
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm font-medium">{t(`${k}.managerLimitTitle`)}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && !data ? <LoadError error={error} /> : (
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(Number(typed)); }}>
            <div className="space-y-2">
              <Label className="text-xs" htmlFor="stream-manager-limit">{t(`${k}.managerLimitLabel`)}</Label>
              <Input
                id="stream-manager-limit"
                type="number"
                min={1}
                max={data?.max}
                step={1}
                required
                className="max-w-[8rem]"
                disabled={!data}
                value={typed ?? data?.limit ?? ''}
                onChange={(e) => setTyped(e.target.value)}
              />
              <p className="text-[11px] text-muted-foreground">{t(`${k}.managerLimitHint`)}</p>
            </div>
            <Button type="submit" size="sm" disabled={!data || save.isPending || typed === null || Number(typed) === data.limit}>{t('common.save')}</Button>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
