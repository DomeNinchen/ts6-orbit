import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Copy, ImageIcon, UserRound, X } from 'lucide-react';
import { CLIENT_PLATFORMS, REQUEST_LIMIT_COUNT_MAX, REQUEST_LIMIT_MINUTES_MAX } from '@ts6/common';
import type { ClientPlatform, MusicBotSummary, RadioStationInfo, SongInfo } from '@ts6/common';
import { musicBotsApi } from '@/api/music.api';
import { useCreateMusicBot, useDeleteBotAvatar, useDescriptionPlaceholders, useNewBotTarget, useUpdateMusicBot, useUploadBotAvatar } from '@/hooks/use-music-bots';
import { useSongs } from '@/hooks/use-music-library';
import { useRadioStations } from '@/hooks/use-radio-stations';
import { serverCapabilities, useServers } from '@/hooks/use-servers';
import { useServerStore } from '@/stores/server.store';
import { BotIdentityPanel, IdentityImportInput, isInvalidIdentityError } from '@/components/bots/BotIdentity';
import { ExemptGroups } from '@/components/bots/ExemptGroups';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { errorReason } from '@/lib/ts-errors';

const EMPTY = {
  name: '', serverConfigId: '', nickname: 'MusicBot', serverPassword: '', defaultChannel: '', channelPassword: '', voicePort: 9987, volume: 50, autoStart: false, descriptionTemplate: '',
  autoplayMode: 'none' as 'none' | 'song' | 'radio', autoplaySongId: '', autoplayRadioStationId: '', idlePauseEnabled: false, idlePauseMinutes: 5,
  voteSkipEnabled: true, voteSkipPercent: '50', voteSkipMinVotes: '1', voteSkipHint: false, fairQueue: false, keepReconnecting: false,
  requestLimitCount: '0', requestLimitMinutes: '10', requestQueueMax: '0', requestExemptGroups: '',
  normalizeLoudness: false, loudnessTargetLufs: '-16', clientPlatform: 'Linux' as ClientPlatform, identity: '',
};

const formOf = (bot: MusicBotSummary): typeof EMPTY => ({
  name: bot.name,
  serverConfigId: String(bot.serverConfigId),
  nickname: bot.nickname,
  serverPassword: bot.serverPassword || '',
  defaultChannel: bot.defaultChannel || '',
  channelPassword: bot.channelPassword || '',
  voicePort: bot.voicePort ?? 9987,
  volume: bot.volume,
  autoStart: bot.autoStart,
  descriptionTemplate: bot.descriptionTemplate || '',
  autoplayMode: bot.autoplayMode,
  autoplaySongId: bot.autoplaySongId != null ? String(bot.autoplaySongId) : '',
  autoplayRadioStationId: bot.autoplayRadioStationId != null ? String(bot.autoplayRadioStationId) : '',
  // 0 is stored for "off"; the field then starts at 5 for when it is switched on
  idlePauseEnabled: (bot.idlePauseMinutes ?? 0) > 0,
  idlePauseMinutes: bot.idlePauseMinutes || 5,
  voteSkipEnabled: bot.voteSkipEnabled,
  voteSkipPercent: String(bot.voteSkipPercent),
  voteSkipMinVotes: String(bot.voteSkipMinVotes),
  voteSkipHint: bot.voteSkipHint,
  fairQueue: bot.fairQueue ?? false,
  keepReconnecting: bot.keepReconnecting ?? false,
  requestLimitCount: String(bot.requestLimitCount ?? 0),
  requestLimitMinutes: String(bot.requestLimitMinutes ?? 10),
  requestQueueMax: String(bot.requestQueueMax ?? 0),
  requestExemptGroups: bot.requestExemptGroups ?? '',
  normalizeLoudness: bot.normalizeLoudness ?? false,
  loudnessTargetLufs: String(bot.loudnessTargetLufs ?? -16),
  clientPlatform: bot.clientPlatform ?? 'Linux',
  identity: '',
});

/**
 * The form for a new music bot, or for `bot`. With `onSubmit` it hands over what was filled in instead of creating a bot,
 * and does not ask for what belongs to one server (#714).
 */
/** A day, as the backend has it. */
const IDLE_PAUSE_MAX = 1440;

export function MusicBotDialog({ bot = null, onSubmit, onClose }: { bot?: MusicBotSummary | null; onSubmit?: (form: Record<string, unknown> & { name: string }) => void; onClose: () => void }) {
  const { t } = useTranslation();
  const newBot = useNewBotTarget();
  const { data: servers, error: serversError } = useServers();
  const { selectedConfigId } = useServerStore();
  const createBot = useCreateMusicBot();
  const updateBot = useUpdateMusicBot();
  const uploadAvatar = useUploadBotAvatar();
  const deleteAvatar = useDeleteBotAvatar();
  const { data: placeholders } = useDescriptionPlaceholders();

  const [editBot, setEditBot] = useState(bot);
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [avatarRemoved, setAvatarRemoved] = useState(false);
  const [form, setForm] = useState(() => (bot ? formOf(bot) : { ...EMPTY, ...newBot.start }));

  // Whole numbers in the API's ranges; checked on the text so an emptied field is an error, not 0
  const inRange = (v: string, min: number, max: number) => /^\d+$/.test(v.trim()) && Number(v) >= min && Number(v) <= max;
  const voteSkipPercentValid = inRange(form.voteSkipPercent, 0, 100);
  const voteSkipMinValid = inRange(form.voteSkipMinVotes, 1, 100);
  // Empty stands for the default name; an old name outside the limits does not stop other changes to its bot.
  const nicknameLength = [...form.nickname.trim()].length;
  const nicknameValid = (editBot ? form.nickname === editBot.nickname : form.nickname === '') || (nicknameLength >= 3 && nicknameLength <= 30);
  const idlePauseValid = !form.idlePauseEnabled || inRange(String(form.idlePauseMinutes), 1, IDLE_PAUSE_MAX);
  const limitCountValid = inRange(form.requestLimitCount, 0, REQUEST_LIMIT_COUNT_MAX);
  const limitMinutesValid = inRange(form.requestLimitMinutes, 1, REQUEST_LIMIT_MINUTES_MAX);
  const queueMaxValid = inRange(form.requestQueueMax, 0, REQUEST_LIMIT_COUNT_MAX);
  // Whole LUFS from -30 to -6 (the API's range)
  const loudnessTargetValid = /^-\d+$/.test(form.loudnessTargetLufs.trim()) && Number(form.loudnessTargetLufs) >= -30 && Number(form.loudnessTargetLufs) <= -6;

  // Fields create and update send alike
  const formSettings = () => ({
    serverPassword: form.serverPassword || undefined,
    defaultChannel: form.defaultChannel || undefined,
    channelPassword: form.channelPassword || undefined,
    voicePort: form.voicePort,
    volume: form.volume,
    autoStart: form.autoStart,
    descriptionTemplate: form.descriptionTemplate || undefined,
    autoplayMode: form.autoplayMode,
    autoplaySongId: form.autoplayMode === 'song' && form.autoplaySongId ? Number.parseInt(form.autoplaySongId, 10) : undefined,
    autoplayRadioStationId: form.autoplayMode === 'radio' && form.autoplayRadioStationId ? Number.parseInt(form.autoplayRadioStationId, 10) : undefined,
    idlePauseMinutes: form.idlePauseEnabled ? form.idlePauseMinutes : 0,
    voteSkipEnabled: form.voteSkipEnabled,
    voteSkipPercent: Number(form.voteSkipPercent),
    voteSkipMinVotes: Number(form.voteSkipMinVotes),
    voteSkipHint: form.voteSkipHint,
    fairQueue: form.fairQueue,
    keepReconnecting: form.keepReconnecting,
    requestLimitCount: Number(form.requestLimitCount),
    requestLimitMinutes: Number(form.requestLimitMinutes),
    requestQueueMax: Number(form.requestQueueMax),
    requestExemptGroups: form.requestExemptGroups,
    normalizeLoudness: form.normalizeLoudness,
    loudnessTargetLufs: loudnessTargetValid ? Number(form.loudnessTargetLufs) : undefined,
    clientPlatform: form.clientPlatform,
  });
  const serverList = Array.isArray(servers) ? servers : [];
  // The description is set through WebQuery; on a connection without an API key it is never shown (the voice
  // connection itself cannot set it), so the field says so instead of silently doing nothing.
  const descriptionUnavailable = !serverCapabilities(serverList.find((s: any) => String(s.id) === String(form.serverConfigId || selectedConfigId))).hasWebQuery;

  // Scoped to whichever server this bot belongs to (or is being created for),
  // for the autoplay song/station pickers below.
  const autoplayServerConfigId = editBot ? editBot.serverConfigId : (Number.parseInt(form.serverConfigId, 10) || null);
  const { data: autoplaySongs, error: autoplaySongsError } = useSongs(autoplayServerConfigId);
  const { data: autoplayStations, error: autoplayStationsError } = useRadioStations(autoplayServerConfigId);

  const handleCreate = () => {
    const configId = Number.parseInt(form.serverConfigId, 10);
    if (!configId) { toast.error(t('pages.musicBots.botsTab.selectServerError')); return; }
    // Not callbacks of mutate(): those are left out once this dialog is closed.
    createBot.mutateAsync({
      name: form.name,
      serverConfigId: configId,
      nickname: form.nickname || 'MusicBot',
      ...formSettings(),
      identity: form.identity.trim() || undefined,
    }).then(
      (result: { id: number }) => {
        toast.success(t('pages.musicBots.botsTab.botCreated'));
        if (avatarFile) uploadAvatar.mutate({ id: result.id, file: avatarFile });
        onClose();
      },
      // An unreadable identity is refused with a reason the user can act on
      (err: any) => toast.error(t('pages.musicBots.botsTab.createFailed'), { description: isInvalidIdentityError(err) ? t('pages.musicBots.botsTab.identity.invalid') : errorReason(err, t) }),
    );
  };

  const handleUpdate = () => {
    if (!editBot) return;
    updateBot.mutateAsync({ id: editBot.id, data: {
      name: form.name,
      nickname: form.nickname,
      ...formSettings(),
    }}).then(
      () => {
        toast.success(t('pages.musicBots.botsTab.botUpdated'));
        if (avatarFile) uploadAvatar.mutate({ id: editBot.id, file: avatarFile });
        else if (avatarRemoved) deleteAvatar.mutate(editBot.id);
        onClose();
      },
      (err) => toast.error(t('pages.musicBots.botsTab.updateFailed'), { description: errorReason(err, t) }),
    );
  };

  const submit = () => {
    if (editBot) handleUpdate();
    else if (onSubmit) onSubmit({ name: form.name.trim(), nickname: form.nickname || 'MusicBot', ...formSettings() });
    else handleCreate();
  };
  const createLabel = onSubmit ? 'common.add' : 'pages.musicBots.shared.create';

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto" data-testid="music-bot-dialog">
        <DialogHeader><DialogTitle>{editBot ? t('pages.musicBots.botsTab.editBotTitle') : t('pages.musicBots.botsTab.newBotTitle')}</DialogTitle></DialogHeader>
        <div className="space-y-3">
          {onSubmit && <p className="text-xs text-muted-foreground">{t('pages.templates.deploy.source.newBotHint')}</p>}
          {!onSubmit && (
            <>
              <div className="rounded-md bg-amber-500/10 border border-amber-500/20 p-3">
                <p className="text-xs text-amber-800 dark:text-amber-500">
                  {t('pages.musicBots.botsTab.avatarBugNoticePrefix')}{' '}
                  <a href="https://github.com/teamspeak/teamspeak6-server/issues/122" target="_blank" rel="noreferrer" className="underline">{t('pages.musicBots.botsTab.reportedUpstream')}</a>.
                </p>
              </div>
              <div>
                <p className="text-xs font-medium mb-1.5">{t('pages.musicBots.botsTab.avatarLabel')}</p>
                <AvatarPicker
                  botId={editBot?.id ?? null}
                  hasAvatar={!!editBot?.hasAvatar && !avatarRemoved}
                  localFile={avatarFile}
                  onPick={(file) => { setAvatarFile(file); if (file) setAvatarRemoved(false); }}
                  onRemove={() => setAvatarRemoved(true)}
                />
              </div>
            </>
          )}
          <div>
            <Label className="text-xs" htmlFor="bot-name">{t('pages.musicBots.shared.name')}</Label>
            <Input id="bot-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder={t('pages.musicBots.botsTab.namePlaceholder')} />
          </div>
          {!editBot && !onSubmit && newBot.pick && (
            <div>
              <Label className="text-xs" htmlFor="bot-server">{t('pages.musicBots.botsTab.serverLabel')}</Label>
              <Select value={form.serverConfigId} onValueChange={(v) => setForm({ ...form, ...newBot.on(v) })}>
                <SelectTrigger id="bot-server"><SelectValue placeholder={t('pages.musicBots.botsTab.selectServerPlaceholder')} /></SelectTrigger>
                <SelectContent>
                  {serversError && !servers && <LoadError error={serversError} />}
                  {serverList.map((s: any) => (
                    <SelectItem key={s.id} value={String(s.id)}>{s.name} ({s.host})</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          {!onSubmit && (
            <div>
              <Label className="text-xs" htmlFor="bot-voice-port">{t('pages.musicBots.botsTab.voicePortLabel')}</Label>
              <Input id="bot-voice-port" type="number" value={form.voicePort} onChange={(e) => setForm({ ...form, voicePort: Number.parseInt(e.target.value, 10) || 9987 })} placeholder="9987" />
            </div>
          )}
          <div>
            <Label className="text-xs" htmlFor="bot-nickname">{t('pages.musicBots.botsTab.nicknameLabel')}</Label>
            <Input id="bot-nickname" value={form.nickname} onChange={(e) => setForm({ ...form, nickname: e.target.value })} placeholder="MusicBot" aria-invalid={!nicknameValid} aria-describedby={nicknameValid ? undefined : 'bot-nickname-error'} />
            {!nicknameValid && <p id="bot-nickname-error" className="text-[11px] text-destructive mt-1">{t('pages.musicBots.botPlayerCard.connection.kind.nickname')}</p>}
          </div>
          <div>
            <Label className="text-xs" htmlFor="bot-client-platform">{t('pages.musicBots.botsTab.clientPlatformLabel')}</Label>
            <Select value={form.clientPlatform} onValueChange={(v) => setForm({ ...form, clientPlatform: v as ClientPlatform })}>
              <SelectTrigger id="bot-client-platform"><SelectValue /></SelectTrigger>
              <SelectContent>
                {CLIENT_PLATFORMS.map((p) => <SelectItem key={p} value={p}>{p}</SelectItem>)}
              </SelectContent>
            </Select>
            <p className="text-[11px] text-muted-foreground mt-1">{t('pages.musicBots.botsTab.clientPlatformHint')}</p>
          </div>
          {editBot && (
            <div>
              <Label className="text-xs" htmlFor="bot-uid">{t('pages.musicBots.botsTab.uidLabel')}</Label>
              <div className="flex gap-2">
                <Input
                  id="bot-uid"
                  readOnly
                  value={editBot.uid ?? ''}
                  onFocus={(e) => e.target.select()}
                  className="font-mono text-xs"
                  aria-label={t('pages.musicBots.botsTab.uidLabel')}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="shrink-0"
                  disabled={!editBot.uid}
                  title={t('common.copy')}
                  aria-label={t('common.copy')}
                  onClick={() => {
                    // The browser only offers the clipboard on https and on localhost
                    if (!navigator.clipboard) { toast.error(t('pages.musicBots.botsTab.uidCopyFailed')); return; }
                    navigator.clipboard.writeText(editBot.uid!).then(
                      () => toast.success(t('pages.musicBots.botsTab.uidCopied')),
                      () => toast.error(t('pages.musicBots.botsTab.uidCopyFailed')),
                    );
                  }}
                >
                  <Copy className="h-4 w-4" />
                </Button>
              </div>
              {editBot.uid
                ? <p className="text-[11px] text-muted-foreground mt-1">{t('pages.musicBots.botsTab.uidHint')}</p>
                : <p className="text-[11px] text-amber-800 dark:text-amber-500 mt-1">{t('pages.musicBots.botsTab.uidMissing')}</p>}
              {editBot.uid && (
                <div className="mt-3">
                  <BotIdentityPanel botId={editBot.id} onReplaced={(uid) => setEditBot({ ...editBot, uid })} />
                </div>
              )}
            </div>
          )}
          {!editBot && !onSubmit && (
            <div>
              <Label className="text-xs" htmlFor="bot-identity-import">{t('pages.musicBots.botsTab.identity.importLabel')}</Label>
              <IdentityImportInput id="bot-identity-import" value={form.identity} onChange={(identity) => setForm({ ...form, identity })} />
              <p className="text-[11px] text-muted-foreground mt-1">{t('pages.musicBots.botsTab.identity.createHint')} {t('pages.musicBots.botsTab.identity.importHint')}</p>
            </div>
          )}
          {!onSubmit && (
            <>
              <div>
                <Label className="text-xs" htmlFor="bot-server-password">{t('pages.musicBots.botsTab.serverPasswordLabel')}</Label>
                <Input id="bot-server-password" type="password" value={form.serverPassword} onChange={(e) => setForm({ ...form, serverPassword: e.target.value })} placeholder={t('pages.musicBots.botsTab.leaveEmptyIfNone')} />
              </div>
              <div>
                <Label className="text-xs" htmlFor="bot-default-channel">{t('pages.musicBots.botsTab.defaultChannelLabel')}</Label>
                <Input id="bot-default-channel" value={form.defaultChannel} onChange={(e) => setForm({ ...form, defaultChannel: e.target.value })} placeholder={t('pages.musicBots.botsTab.defaultChannelPlaceholder')} />
              </div>
              <div>
                <Label className="text-xs" htmlFor="bot-channel-password">{t('pages.musicBots.botsTab.channelPasswordLabel')}</Label>
                <Input id="bot-channel-password" type="password" value={form.channelPassword} onChange={(e) => setForm({ ...form, channelPassword: e.target.value })} placeholder={t('pages.musicBots.botsTab.leaveEmptyIfNone')} />
              </div>
            </>
          )}
          <div>
            <p className="text-xs font-medium">{t('pages.musicBots.botsTab.volumeLabel', { percent: form.volume })}</p>
            <Slider aria-label={t('pages.musicBots.botsTab.volumeLabel', { percent: form.volume })} value={[form.volume]} max={100} step={1} onValueChange={([v]) => setForm({ ...form, volume: v })} />
          </div>
          {!onSubmit && (
            <div className="flex items-center gap-2">
              <Switch id="bot-auto-start" checked={form.autoStart} onCheckedChange={(v) => setForm({ ...form, autoStart: v })} />
              <Label className="text-xs" htmlFor="bot-auto-start">{t('pages.musicBots.botsTab.autoStartLabel')}</Label>
            </div>
          )}
          <div>
            <div className="flex items-center gap-2">
              <Switch id="bot-keep-reconnecting" checked={form.keepReconnecting} onCheckedChange={(v) => setForm({ ...form, keepReconnecting: v })} />
              <Label className="text-xs" htmlFor="bot-keep-reconnecting">{t('pages.musicBots.botsTab.keepReconnectingLabel')}</Label>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1">{t('pages.musicBots.botsTab.keepReconnectingHint')}</p>
          </div>
          <div>
            <Label className="text-xs" htmlFor="bot-autoplay">{t('pages.musicBots.botsTab.autoplayLabel')}</Label>
            <p className="text-[11px] text-muted-foreground mb-1.5">
              {t('pages.musicBots.botsTab.autoplayHint')}
            </p>
            <Select
              value={form.autoplayMode}
              onValueChange={(v: 'none' | 'song' | 'radio') => setForm({ ...form, autoplayMode: v, autoplaySongId: '', autoplayRadioStationId: '' })}
            >
              <SelectTrigger id="bot-autoplay"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">{t('pages.musicBots.botsTab.autoplayOff')}</SelectItem>
                <SelectItem value="song">{t('pages.musicBots.botsTab.autoplaySong')}</SelectItem>
                <SelectItem value="radio">{t('pages.musicBots.botsTab.autoplayRadio')}</SelectItem>
              </SelectContent>
            </Select>
            {form.autoplayMode === 'song' && (
              <Select value={form.autoplaySongId} onValueChange={(v) => setForm({ ...form, autoplaySongId: v })}>
                <SelectTrigger className="mt-1.5" aria-label={t('pages.musicBots.botsTab.autoplaySong')}><SelectValue placeholder={t('pages.musicBots.botsTab.chooseSongPlaceholder')} /></SelectTrigger>
                <SelectContent>
                  {autoplaySongsError && !autoplaySongs && <LoadError error={autoplaySongsError} />}
                  {((autoplaySongs as SongInfo[] | undefined) ?? [])
                    .filter((s) => s.mediaType === 'audio')
                    .map((s) => (
                      <SelectItem key={s.id} value={String(s.id)}>{s.title}</SelectItem>
                    ))}
                </SelectContent>
              </Select>
            )}
            {form.autoplayMode === 'radio' && (
              <Select value={form.autoplayRadioStationId} onValueChange={(v) => setForm({ ...form, autoplayRadioStationId: v })}>
                <SelectTrigger className="mt-1.5" aria-label={t('pages.musicBots.botsTab.autoplayRadio')}><SelectValue placeholder={t('pages.musicBots.botsTab.chooseStationPlaceholder')} /></SelectTrigger>
                <SelectContent>
                  {autoplayStationsError && !autoplayStations && <LoadError error={autoplayStationsError} />}
                  {((autoplayStations as RadioStationInfo[] | undefined) ?? []).map((s) => (
                    <SelectItem key={s.id} value={String(s.id)}>{s.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>
          <div>
            <div className="flex items-center gap-2">
              <Switch id="bot-idle-pause-enabled" checked={form.idlePauseEnabled} onCheckedChange={(v) => setForm({ ...form, idlePauseEnabled: v })} />
              <Label className="text-xs" htmlFor="bot-idle-pause-enabled">{t('pages.musicBots.botsTab.idlePauseLabel')}</Label>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1">
              {t('pages.musicBots.botsTab.idlePauseHint')}
            </p>
            {form.idlePauseEnabled && (
              <div className="mt-1.5">
                <Label className="text-xs" htmlFor="bot-idle-pause">{t('pages.musicBots.botsTab.idlePauseMinutesLabel')}</Label>
                <Input
                  id="bot-idle-pause"
                  type="number"
                  min={1}
                  max={IDLE_PAUSE_MAX}
                  step={1}
                  className="max-w-[8rem]"
                  value={form.idlePauseMinutes}
                  aria-invalid={!idlePauseValid}
                  aria-describedby={idlePauseValid ? undefined : 'bot-idle-pause-error'}
                  onChange={(e) => setForm({ ...form, idlePauseMinutes: Number(e.target.value) })}
                />
                {!idlePauseValid && <p id="bot-idle-pause-error" className="text-[11px] text-destructive mt-1">{t('pages.musicBots.botsTab.wholeNumberError', { min: 1, max: IDLE_PAUSE_MAX })}</p>}
              </div>
            )}
          </div>
          <div>
            <div className="flex items-center gap-2">
              <Switch id="bot-fair-queue" checked={form.fairQueue} onCheckedChange={(v) => setForm({ ...form, fairQueue: v })} />
              <Label className="text-xs" htmlFor="bot-fair-queue">{t('pages.musicBots.botsTab.fairQueueLabel')}</Label>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1">{t('pages.musicBots.botsTab.fairQueueHint')}</p>
          </div>
          <div role="group" aria-labelledby="bot-request-limits">
            <Label className="text-xs" id="bot-request-limits">{t('pages.musicBots.botsTab.requestLimitsLabel')}</Label>
            <p className="text-[11px] text-muted-foreground mt-1">{t('pages.musicBots.botsTab.requestLimitsHint')}</p>
            <div className="mt-1.5 grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <Label className="text-xs" htmlFor="bot-request-count">{t('pages.musicBots.botsTab.requestLimitCountLabel')}</Label>
                <Input
                  id="bot-request-count"
                  type="number"
                  min={0}
                  max={REQUEST_LIMIT_COUNT_MAX}
                  step={1}
                  className="max-w-[8rem]"
                  value={form.requestLimitCount}
                  aria-invalid={!limitCountValid}
                  aria-describedby={limitCountValid ? undefined : 'bot-request-count-error'}
                  onChange={(e) => setForm({ ...form, requestLimitCount: e.target.value })}
                />
                {!limitCountValid && <p id="bot-request-count-error" className="text-[11px] text-destructive mt-1">{t('pages.musicBots.botsTab.wholeNumberError', { min: 0, max: REQUEST_LIMIT_COUNT_MAX })}</p>}
              </div>
              <div>
                <Label className="text-xs" htmlFor="bot-request-minutes">{t('pages.musicBots.botsTab.requestLimitMinutesLabel')}</Label>
                <Input
                  id="bot-request-minutes"
                  type="number"
                  min={1}
                  max={REQUEST_LIMIT_MINUTES_MAX}
                  step={1}
                  className="max-w-[8rem]"
                  value={form.requestLimitMinutes}
                  aria-invalid={!limitMinutesValid}
                  aria-describedby={limitMinutesValid ? undefined : 'bot-request-minutes-error'}
                  onChange={(e) => setForm({ ...form, requestLimitMinutes: e.target.value })}
                />
                {!limitMinutesValid && <p id="bot-request-minutes-error" className="text-[11px] text-destructive mt-1">{t('pages.musicBots.botsTab.wholeNumberError', { min: 1, max: REQUEST_LIMIT_MINUTES_MAX })}</p>}
              </div>
              <div>
                <Label className="text-xs" htmlFor="bot-request-queue">{t('pages.musicBots.botsTab.requestQueueMaxLabel')}</Label>
                <Input
                  id="bot-request-queue"
                  type="number"
                  min={0}
                  max={REQUEST_LIMIT_COUNT_MAX}
                  step={1}
                  className="max-w-[8rem]"
                  value={form.requestQueueMax}
                  aria-invalid={!queueMaxValid}
                  aria-describedby={queueMaxValid ? undefined : 'bot-request-queue-error'}
                  onChange={(e) => setForm({ ...form, requestQueueMax: e.target.value })}
                />
                {!queueMaxValid && <p id="bot-request-queue-error" className="text-[11px] text-destructive mt-1">{t('pages.musicBots.botsTab.wholeNumberError', { min: 0, max: REQUEST_LIMIT_COUNT_MAX })}</p>}
              </div>
            </div>
          </div>
          {!onSubmit && !!Number(form.serverConfigId) && (
            <ExemptGroups
              configId={Number(form.serverConfigId)}
              voicePort={form.voicePort}
              value={form.requestExemptGroups}
              onChange={(requestExemptGroups) => setForm({ ...form, requestExemptGroups })}
            />
          )}
          <div>
            <div className="flex items-center gap-2">
              <Switch id="bot-normalize-loudness" checked={form.normalizeLoudness} onCheckedChange={(v) => setForm({ ...form, normalizeLoudness: v })} />
              <Label className="text-xs" htmlFor="bot-normalize-loudness">{t('pages.musicBots.botsTab.normalizeLoudnessLabel')}</Label>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1">{t('pages.musicBots.botsTab.normalizeLoudnessHint')}</p>
            {form.normalizeLoudness && (
              <div className="mt-1.5">
                <Label className="text-xs" htmlFor="bot-loudness-target">{t('pages.musicBots.botsTab.loudnessTargetLabel')}</Label>
                <Input
                  id="bot-loudness-target"
                  type="number"
                  min={-30}
                  max={-6}
                  step={1}
                  className="max-w-[8rem]"
                  value={form.loudnessTargetLufs}
                  aria-invalid={!loudnessTargetValid}
                  aria-describedby={loudnessTargetValid ? 'bot-loudness-target-hint' : 'bot-loudness-target-error'}
                  onChange={(e) => setForm({ ...form, loudnessTargetLufs: e.target.value })}
                />
                {loudnessTargetValid
                  ? <p id="bot-loudness-target-hint" className="text-[11px] text-muted-foreground mt-1">{t('pages.musicBots.botsTab.loudnessTargetHint')}</p>
                  : <p id="bot-loudness-target-error" className="text-[11px] text-destructive mt-1">{t('pages.musicBots.botsTab.loudnessTargetError')}</p>}
                <LoudnessProgress />
              </div>
            )}
          </div>
          <div>
            <div className="flex items-center gap-2">
              <Switch id="bot-vote-skip-enabled" checked={form.voteSkipEnabled} onCheckedChange={(v) => setForm({ ...form, voteSkipEnabled: v })} />
              <Label className="text-xs" htmlFor="bot-vote-skip-enabled">{t('pages.musicBots.botsTab.voteSkipLabel')}</Label>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1">{t('pages.musicBots.botsTab.voteSkipHint')}</p>
            {form.voteSkipEnabled && (
              <div className="mt-1.5 grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <Label className="text-xs" htmlFor="bot-vote-skip-percent">{t('pages.musicBots.botsTab.voteSkipPercentLabel')}</Label>
                  <Input
                    id="bot-vote-skip-percent"
                    type="number"
                    min={0}
                    max={100}
                    step={1}
                    className="max-w-[8rem]"
                    value={form.voteSkipPercent}
                    aria-invalid={!voteSkipPercentValid}
                    aria-describedby={voteSkipPercentValid ? undefined : 'bot-vote-skip-percent-error'}
                    onChange={(e) => setForm({ ...form, voteSkipPercent: e.target.value })}
                  />
                  {!voteSkipPercentValid && (
                    <p id="bot-vote-skip-percent-error" className="text-[11px] text-destructive mt-1">{t('pages.musicBots.botsTab.voteSkipPercentError')}</p>
                  )}
                </div>
                <div>
                  <Label className="text-xs" htmlFor="bot-vote-skip-min">{t('pages.musicBots.botsTab.voteSkipMinVotesLabel')}</Label>
                  <Input
                    id="bot-vote-skip-min"
                    type="number"
                    min={1}
                    max={100}
                    step={1}
                    className="max-w-[8rem]"
                    value={form.voteSkipMinVotes}
                    aria-invalid={!voteSkipMinValid}
                    aria-describedby={voteSkipMinValid ? undefined : 'bot-vote-skip-min-error'}
                    onChange={(e) => setForm({ ...form, voteSkipMinVotes: e.target.value })}
                  />
                  {!voteSkipMinValid && (
                    <p id="bot-vote-skip-min-error" className="text-[11px] text-destructive mt-1">{t('pages.musicBots.botsTab.voteSkipMinVotesError')}</p>
                  )}
                </div>
                <div className="sm:col-span-2">
                  <div className="flex items-center gap-2">
                    <Switch id="bot-vote-skip-hint" checked={form.voteSkipHint} onCheckedChange={(v) => setForm({ ...form, voteSkipHint: v })} />
                    <Label className="text-xs" htmlFor="bot-vote-skip-hint">{t('pages.musicBots.botsTab.voteSkipHintLabel')}</Label>
                  </div>
                  <p className="text-[11px] text-muted-foreground mt-1">{t('pages.musicBots.botsTab.voteSkipHintHint')}</p>
                </div>
              </div>
            )}
          </div>
          <div>
            <Label className="text-xs" htmlFor="bot-description">{t('pages.musicBots.botsTab.descriptionTemplateLabel')}</Label>
            <Textarea
              id="bot-description"
              value={form.descriptionTemplate}
              onChange={(e) => setForm({ ...form, descriptionTemplate: e.target.value })}
              placeholder={t('pages.musicBots.botsTab.descriptionTemplatePlaceholder')}
              rows={2}
              className="text-sm"
            />
            {!onSubmit && descriptionUnavailable && (
              <p className="text-[11px] text-amber-800 dark:text-amber-500 mt-1">{t('pages.musicBots.botsTab.descriptionNeedsWebQuery')}</p>
            )}
            {Array.isArray(placeholders) && placeholders.length > 0 && (
              <div className="mt-1.5 space-y-0.5">
                {placeholders.map((p) => (
                  <p key={p.key} className="text-[11px] text-muted-foreground">
                    <code className="bg-muted px-1 rounded">{`{${p.key}}`}</code> — {p.description}
                  </p>
                ))}
              </div>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t('pages.musicBots.shared.cancel')}</Button>
          <Button
            onClick={submit}
            disabled={
              !form.name.trim() || (!editBot && !onSubmit && !form.serverConfigId) || createBot.isPending || updateBot.isPending
              || (form.autoplayMode === 'song' && !form.autoplaySongId)
              || (form.autoplayMode === 'radio' && !form.autoplayRadioStationId)
              || (form.voteSkipEnabled && (!voteSkipPercentValid || !voteSkipMinValid))
              || (form.normalizeLoudness && !loudnessTargetValid)
              || !nicknameValid || !idlePauseValid || !limitCountValid || !limitMinutesValid || !queueMaxValid
            }
          >
            {t(editBot ? 'pages.musicBots.botsTab.save' : createLabel)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ─── Avatar Picker ───────────────────────────────────────────────────────────
// Shows the bot's current avatar (fetched as an authenticated blob - the route
// requires admin auth, so a plain <img src> can't be used), a freshly picked
// local file before it's uploaded, or a placeholder icon.

function AvatarPicker({ botId, hasAvatar, localFile, onPick, onRemove }: {
  botId: number | null;
  hasAvatar: boolean;
  localFile: File | null;
  onPick: (file: File | null) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [remoteUrl, setRemoteUrl] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const localUrl = localFile ? URL.createObjectURL(localFile) : null;

  useEffect(() => {
    setLoadError(null);
    if (localFile || !botId || !hasAvatar) { setRemoteUrl(null); return; }
    let revoke: string | null = null;
    musicBotsApi.avatarBlob(botId).then((blob) => {
      const url = URL.createObjectURL(blob);
      revoke = url;
      setRemoteUrl(url);
    }).catch((err) => { setRemoteUrl(null); setLoadError(err); });
    return () => { if (revoke) URL.revokeObjectURL(revoke); };
  }, [botId, hasAvatar, localFile]);

  useEffect(() => () => { if (localUrl) URL.revokeObjectURL(localUrl); }, [localUrl]);

  const previewUrl = localUrl || remoteUrl;

  return (
    <div className="flex items-center gap-3">
      <div className="h-14 w-14 rounded-full bg-muted flex items-center justify-center overflow-hidden border">
        {previewUrl ? (
          <img src={previewUrl} alt={t('pages.musicBots.avatarPicker.alt')} className="h-full w-full object-cover" />
        ) : (
          <UserRound className="h-6 w-6 text-muted-foreground" />
        )}
      </div>
      <div className="flex flex-col gap-1">
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => fileInputRef.current?.click()}>
            <ImageIcon className="h-3.5 w-3.5 mr-1" /> {previewUrl ? t('pages.musicBots.avatarPicker.change') : t('pages.musicBots.avatarPicker.upload')}
          </Button>
          {previewUrl && (
            <Button type="button" variant="ghost" size="sm" onClick={() => { onRemove(); onPick(null); }}>
              <X className="h-3.5 w-3.5 mr-1" /> {t('pages.musicBots.avatarPicker.remove')}
            </Button>
          )}
        </div>
        {loadError != null && <LoadError error={loadError} />}
        <p className="text-[11px] text-muted-foreground">{t('pages.musicBots.avatarPicker.sizeHint')}</p>
      </div>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        className="hidden"
        onChange={(e) => onPick(e.target.files?.[0] ?? null)}
      />
    </div>
  );
}

/** Progress of measuring the library and radio stations in the background; hidden once nothing is left to do. */
function LoudnessProgress() {
  const { t } = useTranslation();
  const { data } = useQuery({
    queryKey: ['music-bots', 'loudness-status'],
    queryFn: musicBotsApi.loudnessStatus,
    refetchInterval: 5000, // only while the dialog shows the switch on
  });
  if (!data?.running || data.total === 0) return null;
  return (
    <p className="text-[11px] text-muted-foreground mt-1" role="status">
      {t('pages.musicBots.botsTab.loudnessProgress', { done: data.done, total: data.total })}
    </p>
  );
}
