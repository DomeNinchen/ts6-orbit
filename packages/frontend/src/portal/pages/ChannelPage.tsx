import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Lock, Trash2 } from 'lucide-react';
import { PORTAL_CHANNEL_NAME_MAX, PORTAL_CHANNEL_PASSWORD_MAX, PORTAL_CHANNEL_TOPIC_BYTES, portalChannelProblem, type PortalChannelBody, type PortalChannelView } from '@ts6/common';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { errorReason } from '@/lib/ts-errors';
import { portalHttp } from '../portal-api';
import { PortalLoading, PortalMessage, PortalPage, usePortalErrorText } from '../ui';

const EMPTY = { name: '', topic: '', password: '', removePassword: false };

/** "Own channel" (#706): create the one own channel, change its name, topic and password, delete it. */
export default function ChannelPage() {
  const { t, i18n } = useTranslation();
  const errorText = usePortalErrorText();
  const [view, setView] = useState<PortalChannelView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState(EMPTY);
  // What the form was filled with: only what was changed since is sent, whatever somebody did in TeamSpeak meanwhile.
  const [filled, setFilled] = useState({ name: '', topic: '' });
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);

  const load = async () => {
    const next = (await portalHttp.get('/channel')).data as PortalChannelView;
    setView(next);
    return next;
  };
  const fill = (v: PortalChannelView) => {
    const shown = { name: v.channel?.name ?? '', topic: v.channel?.topic ?? '' };
    setFilled(shown);
    setForm({ ...EMPTY, ...shown });
  };
  useEffect(() => { load().then(fill).catch((err) => setLoadError(errorText(err, 'feature'))); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (action: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setNote(null);
    try {
      await action();
      setDeleting(false);
      setNote({ text: done, error: false });
      await load().then(fill).catch(() => { /* the page stays as it was */ });
    } catch (err: any) {
      const code = err?.response?.data?.code;
      // More people than the dialog said: it stays open and asks again with the new number.
      if (code !== 'CHANNEL_OCCUPIED') setDeleting(false);
      setNote({ text: code ? errorReason(err, t) : errorText(err, 'feature'), error: true });
      // What was typed stays; only what TeamSpeak shows is read again.
      await load().catch(() => { /* the page stays as it was */ });
    } finally {
      setBusy(false);
    }
  };

  if (loadError) return <PortalMessage>{loadError}</PortalMessage>;
  if (!view) return <PortalLoading />;
  const channel = view.channel;
  const name = form.name.trim();
  const removePassword = form.removePassword && !!channel?.hasPassword;
  const body: PortalChannelBody = channel ? {
    ...(name !== filled.name ? { name } : {}),
    ...(form.topic !== filled.topic ? { topic: form.topic } : {}),
    ...(removePassword ? { password: '' } : form.password ? { password: form.password } : {}),
  } : { name, topic: form.topic, password: form.password };
  const problem = portalChannelProblem(body, !channel);
  const canSave = !busy && !problem && Object.keys(body).length > 0;
  const problemText = {
    name: t('portal.channel.nameInvalid', { max: PORTAL_CHANNEL_NAME_MAX }),
    topic: t('portal.channel.topicInvalid', { max: PORTAL_CHANNEL_TOPIC_BYTES }),
    password: t('portal.channel.passwordInvalid', { max: PORTAL_CHANNEL_PASSWORD_MAX }),
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    void (channel
      ? run(() => portalHttp.put('/channel', body), t('portal.channel.saved'))
      : run(() => portalHttp.post('/channel', body), t('portal.channel.created', { name })));
  };
  // The number in the dialog must be the current one, so it is read when the dialog opens.
  const askDelete = async () => {
    setNote(null);
    setBusy(true);
    await load().then((v) => setDeleting(v.channel !== null)).catch((err) => setNote({ text: errorText(err, 'feature'), error: true }));
    setBusy(false);
  };
  const field = (key: 'name' | 'topic' | 'password', label: string, input: React.ComponentProps<typeof Input> = {}) => {
    // An empty name is only named once there is a channel to rename; before that the button is just off.
    const wrong = problem === key && (key !== 'name' || form.name !== '' || !!channel);
    return (
      <div className="space-y-1.5">
        <Label htmlFor={`portal-channel-${key}`}>{label}</Label>
        <Input id={`portal-channel-${key}`} value={form[key]} disabled={busy} autoComplete="off" aria-invalid={wrong} aria-describedby={wrong ? `portal-channel-${key}-error` : undefined}
          onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))} {...input} />
        {wrong && <p id={`portal-channel-${key}-error`} role="alert" className="text-destructive">{problemText[key]}</p>}
      </div>
    );
  };

  return (
    <PortalPage title={t('portal.features.channel.name')}>
      <div className="space-y-4 text-sm">
        <p className="text-muted-foreground">{t(channel ? 'portal.channel.introOwn' : 'portal.channel.introNone')}</p>
        {view.deleteEmptyDays > 0 && (
          <p className="text-muted-foreground">
            {t('portal.channel.autoDelete', { count: view.deleteEmptyDays })}
            {channel?.deletedAt && ` ${t('portal.channel.autoDeleteAt', { date: new Date(channel.deletedAt).toLocaleDateString(i18n.language) })}`}
          </p>
        )}
        <p role="status" aria-live="polite" className={note?.error ? 'text-destructive' : 'text-muted-foreground'}>{note?.text ?? ''}</p>
        {!channel && view.parentName === null ? (
          <p className="py-4 text-center text-muted-foreground">{t('portal.channel.errors.notSetUp')}</p>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            {channel
              ? <p>{t('portal.channel.people', { count: channel.people })}</p>
              : <p>{t('portal.channel.parent', { name: view.parentName })}</p>}
            {field('name', t('portal.channel.name'), { required: true })}
            {field('topic', t('portal.channel.topic'))}
            {channel && (
              <p className="flex items-center gap-2 text-muted-foreground">
                {channel.hasPassword && <Lock className="h-4 w-4 shrink-0" aria-hidden />}
                {t(channel.hasPassword ? 'portal.channel.hasPassword' : 'portal.channel.noPassword')}
              </p>
            )}
            {!removePassword && field('password', t(channel?.hasPassword ? 'portal.channel.newPassword' : 'portal.channel.password'), { type: 'password', autoComplete: 'new-password' })}
            {channel?.hasPassword && (
              <label className="flex items-center gap-2">
                <Checkbox checked={removePassword} disabled={busy} onCheckedChange={(v) => setForm((f) => ({ ...f, removePassword: v === true, password: '' }))} />
                {t('portal.channel.removePassword')}
              </label>
            )}
            <div className="flex flex-wrap justify-between gap-2">
              <Button type="submit" disabled={!canSave}>{t(channel ? 'common.save' : 'portal.channel.create')}</Button>
              {channel && (
                <Button type="button" variant="outline" disabled={busy} onClick={() => { void askDelete(); }}>
                  <Trash2 className="mr-1.5 h-4 w-4" aria-hidden />{t('portal.channel.delete')}
                </Button>
              )}
            </div>
          </form>
        )}
      </div>
      <ConfirmDialog
        open={deleting && channel !== null}
        onOpenChange={setDeleting}
        title={t('portal.channel.deleteTitle')}
        description={`${t('portal.channel.deleteText', { name: channel?.name })}${channel?.people ? ` ${t('portal.channel.deletePeople', { count: channel.people })}` : ''}`}
        confirmLabel={t('common.delete')}
        destructive
        loading={busy}
        onConfirm={() => { void run(() => portalHttp.delete('/channel', { params: { people: channel?.people ?? 0 } }), t('portal.channel.deleted', { name: channel?.name })); }}
      >
        {/* Why it asks again: the line on the page is behind the dialog. */}
        {note?.error && <p role="alert" className="text-sm text-destructive">{note.text}</p>}
      </ConfirmDialog>
    </PortalPage>
  );
}
