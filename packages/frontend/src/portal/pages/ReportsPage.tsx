import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { PORTAL_REPORTS_PER_DAY, type PortalReportsView } from '@ts6/common';
import { TicketTextField } from '@/components/shared/TicketThread';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useDate, useLive, useReason } from '../live';
import { portalHttp } from '../portal-api';
import { PortalLoading, PortalMessage, PortalPage } from '../ui';

/** Not a unique ID: the choice "by unique ID". */
const BY_UID = '-';

/** "Report" (#706): tell the team about somebody, and see whether they are done with it. */
export default function ReportsPage() {
  const { t } = useTranslation();
  const date = useDate();
  const reason = useReason();
  const { data, error, load } = useLive<PortalReportsView>('/reports');
  // With the name: whoever is picked may leave the server while the report is being written.
  const [person, setPerson] = useState<{ uid: string; nickname: string } | null>(null);
  const [uid, setUid] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  if (error) return <PortalMessage>{error}</PortalMessage>;
  if (!data) return <PortalLoading />;
  const byUid = person?.uid === BY_UID;
  const people = person && !byUid && !data.people.some((p) => p.uid === person.uid) ? [person, ...data.people] : data.people;
  const target = byUid ? uid.trim() : person?.uid;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setNote(null);
    try {
      await portalHttp.post('/reports', { uid: target, text });
      setPerson(null);
      setUid('');
      setText('');
      setNote({ text: t('portal.reports.sent'), error: false });
    } catch (err) {
      setNote({ text: reason(err), error: true });
    }
    await load();
    setBusy(false);
  };

  return (
    <PortalPage title={t('portal.features.reports.name')}>
      <div className="space-y-5 text-sm">
        <p className="text-muted-foreground">{t('portal.reports.intro')}</p>
        <p role="status" className={note ? (note.error ? 'text-destructive' : '') : 'sr-only'}>{note?.text}</p>
        {data.left === 0 ? <p className="text-muted-foreground">{t('portal.reports.errors.limit', { detail: PORTAL_REPORTS_PER_DAY })}</p> : (
          <form onSubmit={(e) => { void submit(e); }} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="portal-report-person">{t('portal.reports.person')}</Label>
              <Select value={person?.uid ?? ''} disabled={busy} onValueChange={(v) => setPerson(people.find((p) => p.uid === v) ?? { uid: BY_UID, nickname: '' })}>
                <SelectTrigger id="portal-report-person"><SelectValue placeholder={t('portal.reports.choose')} /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={BY_UID}>{t('portal.reports.byUid')}</SelectItem>
                  {people.map((p) => <SelectItem key={p.uid} value={p.uid}>{p.nickname}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            {byUid && (
              <div className="space-y-1.5">
                <Label htmlFor="portal-report-uid">{t('portal.reports.uid')}</Label>
                <Input id="portal-report-uid" value={uid} maxLength={128} disabled={busy} autoComplete="off" spellCheck={false} aria-describedby="portal-report-uid-hint" onChange={(e) => setUid(e.target.value)} />
                <p id="portal-report-uid-hint" className="text-muted-foreground">{t('portal.reports.uidHint')}</p>
              </div>
            )}
            <TicketTextField label={t('portal.reports.text')} value={text} onChange={setText} disabled={busy} />
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <Button type="submit" disabled={busy || !target || !text.trim()}>{t('portal.reports.send')}</Button>
              <span className="text-muted-foreground">{t('portal.reports.left', { count: data.left, max: PORTAL_REPORTS_PER_DAY })}</span>
            </div>
          </form>
        )}
        {data.reports.length > 0 && (
          <section className="space-y-2" aria-labelledby="portal-reports-own">
            <h2 id="portal-reports-own" className="font-semibold">{t('portal.reports.own')}</h2>
            <ul className="divide-y divide-border border-y border-border">
              {data.reports.map((r) => (
                <li key={r.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2.5">
                  <div className="min-w-0 flex-1 basis-40">
                    <p className="break-words font-medium">{r.targetName}</p>
                    <p className="line-clamp-3 whitespace-pre-wrap break-words">{r.text}</p>
                    <p className="text-xs text-muted-foreground">{date(r.reportedAt)}</p>
                  </div>
                  <Badge variant={r.done ? 'success' : 'secondary'} className="whitespace-nowrap">{t(r.done ? 'portal.reports.done' : 'portal.reports.received')}</Badge>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </PortalPage>
  );
}
