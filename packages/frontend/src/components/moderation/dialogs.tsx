import { useEffect, useReducer, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import { MODERATION_LIMITS, renderWarningNotice } from '@ts6/common';
import { Loader2, Search } from 'lucide-react';
import { toast } from 'sonner';
import { moderationApi } from '@/api/moderation.api';
import { useClients } from '@/hooks/use-clients';
import { noticeLanguage, useKnownClients, useModerationAction, useModerationAssignees, usePunishmentGroups, useWarningNotice } from '@/hooks/use-moderation';
import { DeadlineFields, DeadlinePreview, DEFAULT_DEADLINE, formatTempDate, resolveDeadline, type DeadlineInput } from '@/components/temporary-groups/TemporaryGroups';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';

function FormDialog({ title, description, confirmLabel, disabled, busy, onClose, onConfirm, children }: {
  title: string; description?: ReactNode; confirmLabel: string; disabled?: boolean; busy: boolean; onClose: () => void; onConfirm: () => void; children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="min-w-0 break-words px-5 sm:pl-0">{title}</DialogTitle>
          <DialogDescription className="break-words">{description}</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (!disabled && !busy) onConfirm(); }}>
          {children}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
            <Button type="submit" disabled={disabled || busy}>{busy && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden />}{confirmLabel}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** One text: the reason for lifting a warning, a closing note, a new title. */
export function TextDialog({ title, description, label, max, required, initial = '', singleLine, confirmLabel, busy, onClose, onConfirm }: {
  title: string; description?: string; label: string; max: number; required?: boolean; initial?: string; singleLine?: boolean;
  confirmLabel: string; busy: boolean; onClose: () => void; onConfirm: (text: string) => void;
}) {
  const [text, setText] = useState(initial);
  const Field = singleLine ? Input : Textarea;
  return (
    <FormDialog title={title} description={description} confirmLabel={confirmLabel} disabled={required && !text.trim()} busy={busy} onClose={onClose} onConfirm={() => onConfirm(text.trim())}>
      <div className="space-y-2">
        <Label htmlFor="moderation-text">{label}</Label>
        <Field id="moderation-text" value={text} maxLength={max} onChange={(e: { target: { value: string } }) => setText(e.target.value)} autoFocus />
      </div>
    </FormDialog>
  );
}

/**
 * Hands over the ms from now that the deadline fields describe, taken when the button is pressed. A date that has
 * passed while the dialog stood open sends nothing; drawing the dialog again then shows what is wrong with it.
 */
function useDuration(input: DeadlineInput): (send: (durationMs: number) => void) => void {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  return (send) => {
    const now = Date.now();
    const r = resolveDeadline(input, now);
    if ('problem' in r) redraw();
    else send(r.expiresAt - now);
  };
}

/** Warns the client: into the case given, else into its open one or a case of its own. */
export function WarnDialog({ uid, name, caseId, onClose }: { uid: string; name: string; caseId?: number; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const language = noticeLanguage(i18n.language);
  const [notify, setNotify] = useState(true);
  const notice = useWarningNotice().data;
  const [reason, setReason] = useState('');
  const [expires, setExpires] = useState(true);
  const [deadline, setDeadline] = useState<DeadlineInput>(DEFAULT_DEADLINE);
  const warn = useModerationAction((c, s, body: Parameters<typeof moderationApi.warn>[2]) => moderationApi.warn(c, s, body), (tr, w) => {
    if (!w.notice) return tr('pages.moderation.toasts.warned', { name });
    const { sent, waiting, error } = w.notice;
    if (sent.includes('message')) return tr('pages.moderation.toasts.warnedMessage', { name });
    if (sent.length > 0 && waiting) return tr('pages.moderation.toasts.warnedOffline', { name });
    toast.warning(tr(`pages.moderation.toasts.${sent.length > 0 ? 'warnedOfflineOnly' : waiting ? 'warnedWaiting' : 'warnedNotTold'}`, { name, reason: error ?? '' }));
    return undefined;
  });
  const withDuration = useDuration(deadline);
  const send = (durationMs: number | null) => warn.mutate({ uid, caseId, reason: reason.trim(), durationMs, notify, language }, { onSuccess: onClose });
  const now = Date.now();
  const until = resolveDeadline(deadline, now);
  return (
    <FormDialog title={t('pages.moderation.warnings.newTitle', { name })} busy={warn.isPending} confirmLabel={t('pages.moderation.warnings.give')}
      description={caseId === undefined ? t('pages.moderation.warnings.withoutCase') : t('pages.moderation.warnings.intoCase', { id: caseId })}
      disabled={!reason.trim() || (expires && 'problem' in until)} onClose={onClose}
      onConfirm={() => { if (expires) withDuration(send); else send(null); }}>
      <div className="space-y-2">
        <Label htmlFor="moderation-warn-reason">{t('pages.moderation.reason')}</Label>
        <Textarea id="moderation-warn-reason" value={reason} maxLength={MODERATION_LIMITS.reasonMax} onChange={(e) => setReason(e.target.value)} autoFocus />
      </div>
      <div className="flex items-center gap-2">
        <Switch id="moderation-warn-expires" checked={expires} onCheckedChange={setExpires} />
        <Label htmlFor="moderation-warn-expires">{t('pages.moderation.warnings.expires')}</Label>
      </div>
      {expires
        ? <div className="space-y-2"><DeadlineFields value={deadline} onChange={setDeadline} /><DeadlinePreview input={deadline} now={now} /></div>
        : <p className="text-xs text-muted-foreground">{t('pages.moderation.warnings.noExpiryHint')}</p>}
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Checkbox id="moderation-warn-notify" checked={notify} onCheckedChange={(v) => setNotify(v === true)} />
          <Label htmlFor="moderation-warn-notify">{t('pages.moderation.warnings.notify')}</Label>
        </div>
        <p className="text-xs text-muted-foreground">{t(notify ? 'pages.moderation.warnings.notifyHint' : 'pages.moderation.warnings.notTellingHint')}</p>
        {notify && notice && !(expires && 'problem' in until) && (
          <p className="whitespace-pre-wrap break-words rounded-md bg-muted px-3 py-2 text-xs">
            {renderWarningNotice(notice, language, { client: name, reason: reason.trim() || '…', expiresAt: expires && 'expiresAt' in until ? until.expiresAt : null })}
          </p>
        )}
      </div>
    </FormDialog>
  );
}

/** One of the punishment groups an admin named, for a time. */
export function PunishDialog({ caseId, name, onClose }: { caseId: number; name: string; onClose: () => void }) {
  const { t } = useTranslation();
  const groupsQ = usePunishmentGroups();
  const groups = groupsQ.data ?? [];
  const [picked, setPicked] = useState('');
  const sgid = picked || (groups.length === 1 ? String(groups[0].sgid) : '');
  const [deadline, setDeadline] = useState<DeadlineInput>({ ...DEFAULT_DEADLINE, amount: '1' });
  const punish = useModerationAction((c, s, body: { sgid: number; durationMs: number }) => moderationApi.punish(c, s, caseId, body),
    (tr, e) => tr('pages.temporaryGroups.granted', { name, group: groups.find((g) => g.sgid === e.sgid)?.name ?? `#${e.sgid}`, date: formatTempDate(e.expiresAt) }));
  const withDuration = useDuration(deadline);
  const now = Date.now();
  return (
    <FormDialog title={t('pages.moderation.punishments.newTitle', { name })} description={t('pages.moderation.punishments.hint')} busy={punish.isPending} confirmLabel={t('pages.moderation.punishments.give')}
      disabled={!sgid || 'problem' in resolveDeadline(deadline, now)} onClose={onClose}
      onConfirm={() => withDuration((durationMs) => punish.mutate({ sgid: Number(sgid), durationMs }, { onSuccess: onClose }))}>
      {groupsQ.error && !groupsQ.data ? <LoadError error={groupsQ.error} /> : groupsQ.isSuccess && groups.length === 0 ? <p className="text-sm text-muted-foreground">{t('pages.moderation.punishments.none')}</p> : (
        <div className="space-y-2">
          <Label htmlFor="moderation-punishment-group">{t('pages.moderation.punishments.group')}</Label>
          <Select value={sgid} onValueChange={setPicked}>
            <SelectTrigger id="moderation-punishment-group"><SelectValue placeholder={t('pages.moderation.punishments.choose')} /></SelectTrigger>
            <SelectContent>{groups.map((g) => <SelectItem key={g.sgid} value={String(g.sgid)}>{g.name}</SelectItem>)}</SelectContent>
          </Select>
        </div>
      )}
      <div className="space-y-2"><DeadlineFields value={deadline} onChange={setDeadline} /><DeadlinePreview input={deadline} now={now} /></div>
      <p className="text-xs text-muted-foreground">{t('pages.temporaryGroups.accuracyHint')}</p>
    </FormDialog>
  );
}

const NOBODY = 'nobody';

/** Who works on a case. A user who can no longer take one stays listed while the case is theirs. */
export function AssigneeSelect({ id, value, current, onChange, disabled }: { id: string; value: number | null; current?: string | null; onChange: (userId: number | null) => void; disabled?: boolean }) {
  const { t } = useTranslation();
  const { data } = useModerationAssignees();
  const users = data ?? [];
  const gone = value !== null && !users.some((u) => u.id === value);
  return (
    <Select value={value === null ? NOBODY : String(value)} onValueChange={(v) => onChange(v === NOBODY ? null : Number(v))} disabled={disabled}>
      <SelectTrigger id={id} className="h-9 w-full sm:w-56"><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value={NOBODY}>{t('pages.moderation.nobody')}</SelectItem>
        {gone && <SelectItem value={String(value)} disabled>{current ?? `#${value}`}</SelectItem>}
        {users.map((u) => <SelectItem key={u.id} value={String(u.id)}>{u.username}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

export function NewCaseDialog({ uid, name, onClose }: { uid: string; name: string; onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [assigneeUserId, setAssignee] = useState<number | null>(null);
  const create = useModerationAction((c, s, body: Parameters<typeof moderationApi.createCase>[2]) => moderationApi.createCase(c, s, body), (tr, k) => tr('pages.moderation.toasts.created', { id: k.id }));
  return (
    <FormDialog title={t('pages.moderation.newCaseTitle', { name })} description={t('pages.moderation.newCaseHint')} confirmLabel={t('common.create')} disabled={!title.trim()} busy={create.isPending} onClose={onClose}
      onConfirm={() => create.mutate({ uid, title: title.trim(), note: note.trim() || undefined, assigneeUserId }, { onSuccess: (k) => { onClose(); navigate(`/moderation?case=${k.id}`); } })}>
      <div className="space-y-2">
        <Label htmlFor="moderation-case-title">{t('pages.moderation.caseTitle')}</Label>
        <Input id="moderation-case-title" value={title} maxLength={MODERATION_LIMITS.titleMax} onChange={(e) => setTitle(e.target.value)} autoFocus />
      </div>
      <div className="space-y-2">
        <Label htmlFor="moderation-case-note">{t('pages.moderation.firstNote')}</Label>
        <Textarea id="moderation-case-note" value={note} maxLength={MODERATION_LIMITS.noteMax} onChange={(e) => setNote(e.target.value)} />
      </div>
      <div className="space-y-2">
        <Label htmlFor="moderation-case-assignee">{t('pages.moderation.assignee')}</Label>
        <AssigneeSelect id="moderation-case-assignee" value={assigneeUserId} onChange={setAssignee} />
      </div>
    </FormDialog>
  );
}

/** A TeamSpeak unique ID as clients have it: 28 characters from TeamSpeak 3, 44 from TeamSpeak 6. */
const UNIQUE_ID = /^(?:[A-Za-z0-9+/]{27}|[A-Za-z0-9+/]{43})=$/;

/** The way to a client's file: who is online, who the manager holds a record about, or a unique ID. */
export function OpenFileDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), 300);
    return () => clearTimeout(timer);
  }, [text]);
  const { data: clients, error: clientsError } = useClients();
  // Without the list nobody can say who is online.
  const onlineUnknown = !clients && !!clientsError;
  const known = useKnownClients(q);
  const needle = text.trim().toLowerCase();
  const online = (Array.isArray(clients) ? clients : [])
    .filter((c: any) => String(c.client_type) === '0' && c.client_unique_identifier && (!needle || String(c.client_nickname).toLowerCase().includes(needle) || c.client_unique_identifier === text.trim()))
    .slice(0, 20).map((c: any) => ({ uid: String(c.client_unique_identifier), nickname: String(c.client_nickname) }));
  const recorded = (known.data ?? []).filter((k) => !online.some((o) => o.uid === k.uid));
  const list = (title: string, items: Array<{ uid: string; nickname: string; lastAt?: string }>) => items.length > 0 && (
    <section className="space-y-1">
      <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{title}</h3>
      <ul>
        {items.map((k) => (
          <li key={k.uid}>
            <Link to={`/moderation?uid=${encodeURIComponent(k.uid)}`} onClick={onClose} className="-mx-2 flex items-center justify-between gap-3 rounded-md px-2 py-1.5 text-sm hover:bg-muted/50">
              <span className="min-w-0 truncate" title={k.uid}>{k.nickname || k.uid}</span>
              {k.lastAt && <span className="shrink-0 text-xs text-muted-foreground">{formatTempDate(k.lastAt)}</span>}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
  const isUid = UNIQUE_ID.test(text.trim());
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t('pages.moderation.openFile')}</DialogTitle>
          <DialogDescription>{t('pages.moderation.openFileHint')}</DialogDescription>
        </DialogHeader>
        <div className="relative">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" aria-hidden />
          <Input className="pl-8" value={text} onChange={(e) => setText(e.target.value)} placeholder={t('pages.moderation.openFileSearch')} aria-label={t('pages.moderation.openFileSearch')} autoFocus />
        </div>
        {onlineUnknown && <div><p className="text-sm">{t('pages.moderation.onlineUnreadable')}</p><LoadError error={clientsError} /></div>}
        {list(t('pages.moderation.onlineNow'), online)}
        {list(t('pages.moderation.recorded'), recorded)}
        {known.error && !known.data && <LoadError error={known.error} />}
        {online.length + recorded.length === 0 && (isUid
          ? <Button asChild variant="outline"><Link to={`/moderation?uid=${encodeURIComponent(text.trim())}`} onClick={onClose}>{t('pages.moderation.openUid')}</Link></Button>
          : !!clients && known.isSuccess && q === text.trim() && <p className="text-sm text-muted-foreground">{t('pages.moderation.noClientFound')}</p>)}
      </DialogContent>
    </Dialog>
  );
}
