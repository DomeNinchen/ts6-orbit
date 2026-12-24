import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { FileUp, Loader2 } from 'lucide-react';
import { IDENTITY_RAISE_MAX_LEVEL } from '@ts6/common';
import { musicBotsApi } from '@/api/music.api';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { errorReason } from '@/lib/ts-errors';
import { toastError } from '@/lib/toast-error';

const KEY = 'pages.musicBots.botsTab.identity';

/** The backend refused an identity it could not read (code INVALID_IDENTITY): the user's own words for it. */
export function isInvalidIdentityError(err: any): boolean {
  return err?.response?.data?.code === 'INVALID_IDENTITY';
}
// Same ceiling as the backend's IDENTITY_IMPORT_MAX_LENGTH: an export is about 300 characters
const MAX_IMPORT_LENGTH = 8192;

/** A TeamSpeak identity to import (#552): an .ini export loaded from a file, or its identity value pasted.
 * The text goes to the backend only; nothing of it is shown back once saved. */
export function IdentityImportInput({ id, value, onChange }: { id: string; value: string; onChange: (text: string) => void }) {
  const { t } = useTranslation();
  const fileRef = useRef<HTMLInputElement>(null);
  const loadFile = (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_IMPORT_LENGTH) { toast.error(t(`${KEY}.fileTooLarge`)); return; }
    file.text().then(onChange, (err) => toast.error(errorReason(err, t)));
  };
  return (
    <div className="space-y-1.5">
      <Textarea
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={t(`${KEY}.placeholder`)}
        className="font-mono text-xs min-h-[64px]"
        spellCheck={false}
        autoComplete="off"
      />
      <input ref={fileRef} type="file" accept=".ini,text/plain" className="hidden" onChange={(e) => { loadFile(e.target.files?.[0]); e.target.value = ''; }} />
      <Button type="button" variant="outline" size="sm" onClick={() => fileRef.current?.click()}>
        <FileUp className="h-4 w-4 mr-1" /> {t(`${KEY}.chooseFile`)}
      </Button>
    </div>
  );
}

function formatElapsed(since: string): string {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(since).getTime()) / 60000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** Edit dialog (#552): the identity's security level, replacing the identity, and raising its level by hand. */
export function BotIdentityPanel({ botId, onReplaced }: { botId: number; onReplaced: (uid: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [replaceText, setReplaceText] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [target, setTarget] = useState('');

  const { data: raise, error: raiseError } = useQuery({
    queryKey: ['music-bot-identity-raise', botId],
    queryFn: () => musicBotsApi.identityRaise(botId),
    // Poll only while a raise runs (this bot's or another's - the other one blocks the start button)
    refetchInterval: (q) => (q.state.data?.runningBotId != null ? 2000 : false),
  });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['music-bot-identity-raise', botId] });
    qc.invalidateQueries({ queryKey: ['music-bots'] });
  };
  const errorText = (err: any) => (isInvalidIdentityError(err) ? t(`${KEY}.invalid`) : errorReason(err, t));

  const replace = useMutation({
    mutationFn: () => musicBotsApi.replaceIdentity(botId, replaceText),
    onSuccess: (r) => {
      toast.success(t(`${KEY}.replaced`, { uid: r.uid }));
      setReplaceText('');
      setConfirmOpen(false);
      onReplaced(r.uid);
      refresh();
    },
    onError: (err) => { setConfirmOpen(false); toast.error(t(`${KEY}.replaceFailed`), { description: errorText(err) }); },
  });
  const start = useMutation({
    mutationFn: () => musicBotsApi.startIdentityRaise(botId, Number(target)),
    onSuccess: refresh,
    onError: (err) => toast.error(t(`${KEY}.startFailed`), { description: errorText(err) }),
  });
  const cancel = useMutation({ mutationFn: () => musicBotsApi.cancelIdentityRaise(botId), onSuccess: refresh, onError: toastError });

  const level = raise?.level ?? 0;
  const runningHere = raise?.runningBotId === botId;
  const runningElsewhere = raise?.runningBotId != null && !runningHere;
  const targetValid = /^\d+$/.test(target) && Number(target) > level && Number(target) <= IDENTITY_RAISE_MAX_LEVEL;

  return (
    <div className="space-y-3">
      {raiseError && !raise ? <LoadError error={raiseError} /> : (
        <div className="text-xs">
          <span className="text-muted-foreground">{t(`${KEY}.securityLevel`)}: </span>
          <span className="font-mono">{raise ? level : '…'}</span>
        </div>
      )}

      <div className="space-y-1.5">
        <Label className="text-xs" htmlFor="bot-identity-raise-target">{t(`${KEY}.raiseTitle`)}</Label>
        {runningHere && raise ? (
          <div className="flex items-center gap-2 text-xs">
            <Loader2 className="h-4 w-4 animate-spin shrink-0" />
            <span className="flex-1">{t(`${KEY}.running`, { level, target: raise.target, elapsed: formatElapsed(raise.startedAt!) })}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => cancel.mutate()} disabled={cancel.isPending}>{t(`${KEY}.stop`)}</Button>
          </div>
        ) : (
          <div className="flex gap-2">
            <Input
              id="bot-identity-raise-target"
              type="number"
              min={level + 1}
              max={IDENTITY_RAISE_MAX_LEVEL}
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              placeholder={String(Math.min(level + 1, IDENTITY_RAISE_MAX_LEVEL))}
              className="w-24"
              disabled={!raise || runningElsewhere || level >= IDENTITY_RAISE_MAX_LEVEL}
            />
            <Button type="button" variant="outline" size="sm" onClick={() => start.mutate()} disabled={!targetValid || runningElsewhere || start.isPending}>
              {t(`${KEY}.start`)}
            </Button>
          </div>
        )}
        {runningElsewhere && <p className="text-[11px] text-amber-800 dark:text-amber-500">{t(`${KEY}.busyOther`)}</p>}
        {!runningHere && raise?.lastOutcome && <p className="text-[11px] text-muted-foreground">{t(`${KEY}.outcome.${raise.lastOutcome}`)}</p>}
        <p className="text-[11px] text-muted-foreground">{t(`${KEY}.raiseHint`, { max: IDENTITY_RAISE_MAX_LEVEL })}</p>
      </div>

      <div className="space-y-1.5">
        <Label className="text-xs" htmlFor="bot-identity-replace">{t(`${KEY}.replaceLabel`)}</Label>
        <IdentityImportInput id="bot-identity-replace" value={replaceText} onChange={setReplaceText} />
        <Button type="button" variant="outline" size="sm" disabled={!replaceText.trim() || runningHere} onClick={() => setConfirmOpen(true)}>
          {t(`${KEY}.replaceButton`)}
        </Button>
        <p className="text-[11px] text-muted-foreground">{t(`${KEY}.importHint`)} {t(`${KEY}.clonesHint`)}</p>
      </div>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t(`${KEY}.replaceTitle`)}
        description={t(`${KEY}.replaceWarning`)}
        confirmLabel={t(`${KEY}.replaceConfirm`)}
        destructive
        loading={replace.isPending}
        onConfirm={() => replace.mutate()}
      />
    </div>
  );
}
