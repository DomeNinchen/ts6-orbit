import { useState } from 'react';
import { useMutation, useQueries } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { MessageSquare } from 'lucide-react';
import { toast } from 'sonner';
import { TEXT_MESSAGE_MAX_BYTES, utf8Length, type ServerMessageOutcome, type ServerMessageResult } from '@ts6/common';
import { serversApi } from '@/api/servers.api';
import { outcomeReason } from '@/components/shared/BulkResultDialog';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Textarea } from '@/components/ui/textarea';
import { serverCapabilities, useServers } from '@/hooks/use-servers';
import { errorReason } from '@/lib/ts-errors';
import { cn } from '@/lib/utils';
import { useServerStore } from '@/stores/server.store';

const keyOf = (configId: number, sid: number) => `${configId}/${sid}`;
const BADGE = { ok: 'success', skipped: 'warning', failed: 'destructive' } as const;
const PREVIEW_LABEL = { ok: 'pages.misc.messageWillSend', skipped: 'pages.misc.messageWillSkip', failed: 'pages.misc.messageCannot' } as const;
const RESULT_LABEL = { ok: 'pages.misc.messageDone', skipped: 'components.bulkResult.status.skipped', failed: 'components.bulkResult.status.failed' } as const;

/** What would happen, or happened, on each server. */
function MessageReport({ outcomes, preview }: { outcomes: ServerMessageOutcome[]; preview: boolean }) {
  const { t } = useTranslation();
  return (
    <ul className="max-h-60 space-y-2 overflow-y-auto text-sm" data-testid="message-report" aria-live="polite">
      {outcomes.map((o) => (
        <li key={keyOf(o.configId, o.sid)} className="flex flex-col gap-0.5 rounded border border-border p-2">
          <div className="flex items-center gap-2">
            <Badge variant={BADGE[o.status]} className="shrink-0">{t((preview ? PREVIEW_LABEL : RESULT_LABEL)[o.status])}</Badge>
            <span className="min-w-0 break-words font-medium">{o.name}</span>
          </div>
          <span className="break-words text-muted-foreground">{o.status === 'ok' ? t('pages.misc.messageSender', { name: o.sender ?? '?' }) : outcomeReason(o, t)}</span>
        </li>
      ))}
    </ul>
  );
}

/** One message to the ticked virtual servers, also across connections (#707): preview first, then the result per server. */
export function ServerMessageCard() {
  const { t } = useTranslation();
  const { selectedConfigId, selectedSid } = useServerStore();
  const { data: servers, error: serversError } = useServers();
  const connections: { id: number; name: string }[] = (Array.isArray(servers) ? servers : []).filter((s: any) => s.enabled && serverCapabilities(s).hasWebQuery);
  const lists = useQueries({
    queries: connections.map(({ id }) => ({ queryKey: ['virtual-servers', id], queryFn: () => serversApi.listVirtual(id) })),
  });
  const groups = connections.map((c, i) => ({
    ...c,
    error: lists[i].data === undefined ? lists[i].error : null,
    servers: [lists[i].data ?? []].flat().map((v: any) => ({
      key: keyOf(c.id, Number(v.virtualserver_id)), configId: c.id, sid: Number(v.virtualserver_id),
      name: String(v.virtualserver_name || `#${v.virtualserver_id}`), running: v.virtualserver_status === 'online',
    })),
  }));

  const [text, setText] = useState('');
  const [picked, setPicked] = useState(() => new Set([keyOf(selectedConfigId!, selectedSid!)]));
  const [report, setReport] = useState<ServerMessageResult | null>(null);
  const targets = groups.flatMap((g) => g.servers).filter((s) => s.running && picked.has(s.key)).map(({ configId, sid }) => ({ configId, sid }));
  const bytes = utf8Length(text);
  const tooLong = bytes > TEXT_MESSAGE_MAX_BYTES;

  const ready = report?.dryRun ? report.outcomes.filter((o) => o.status === 'ok') : [];
  const send = useMutation({
    // Sent to exactly the servers the preview called ready: one that stopped since then is reported, not dropped.
    mutationFn: (dryRun: boolean) => serversApi.sendMessage(text, dryRun ? targets : ready.map(({ configId, sid }) => ({ configId, sid })), dryRun),
    onSuccess: (result) => {
      if (result.dryRun) return setReport(result);
      const outcomes = [...result.outcomes, ...report!.outcomes.filter((o) => o.status !== 'ok')];
      setReport({ outcomes });
      // Trying again must not reach the others twice.
      const missed = outcomes.filter((o) => o.status !== 'ok');
      if (missed.length > 0) {
        // The report below is gone when the server was switched meanwhile.
        toast.warning(t('pages.misc.messageMissed', { count: missed.length }), { description: missed.map((o) => o.name).join(', ') });
        return setPicked(new Set(missed.map((o) => keyOf(o.configId, o.sid))));
      }
      toast.success(t('pages.misc.messageSentTo', { count: outcomes.length }));
      setText('');
    },
    onError: (err) => toast.error(t('pages.misc.messageSendFailed'), { description: errorReason(err, t) }),
  });

  // What was previewed must be what is sent, so any change asks for a new preview.
  const pick = (keys: string[], on: boolean) => {
    const next = new Set(picked);
    for (const key of keys) {
      if (on) next.add(key);
      else next.delete(key);
    }
    setPicked(next);
    setReport(null);
  };

  return (
    <Card className="card-hero">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium flex items-center gap-2"><MessageSquare className="h-4 w-4 text-primary" /> {t('pages.misc.globalMessage')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-[11px] text-muted-foreground">{t('pages.misc.messageHint')}</p>
        <Textarea
          value={text}
          onChange={(e) => { setText(e.target.value); setReport(null); }}
          placeholder={t('pages.misc.announcementPlaceholder')}
          aria-label={t('pages.misc.globalMessage')}
          disabled={send.isPending}
          rows={3}
          className="text-sm"
        />
        {tooLong && <p className="text-[11px] text-destructive">{t('common.tooLongBytes', { bytes, max: TEXT_MESSAGE_MAX_BYTES })}</p>}

        {serversError && !servers && <LoadError error={serversError} />}
        {servers && groups.length === 0 && <p className="text-sm text-muted-foreground">{t('pages.misc.messageNoServers')}</p>}
        <div className="max-h-60 space-y-3 overflow-y-auto" data-testid="message-servers">
          {groups.map((g) => {
            const running = g.servers.filter((s) => s.running).map((s) => s.key);
            const on = running.filter((key) => picked.has(key)).length;
            const some = on > 0 && on < running.length;
            return (
              <fieldset key={g.id} className="space-y-1.5" disabled={send.isPending}>
                <div className="flex items-center gap-2 text-xs font-medium">
                  <Checkbox
                    aria-label={t('pages.misc.messageAllOf', { name: g.name })}
                    checked={some ? 'indeterminate' : on > 0}
                    disabled={running.length === 0}
                    onCheckedChange={(v) => pick(running, v === true)}
                  />
                  <span className="min-w-0 break-words">{g.name}</span>
                </div>
                {g.error && <LoadError error={g.error} />}
                {g.servers.map((s) => (
                  <label key={s.key} className="ml-6 flex items-center gap-2 text-sm">
                    <Checkbox checked={s.running && picked.has(s.key)} disabled={!s.running} onCheckedChange={(v) => pick([s.key], v === true)} />
                    <span className={cn('min-w-0 break-words', !s.running && 'text-muted-foreground')}>{s.name}</span>
                    {!s.running && <Badge variant="secondary">{t('pages.misc.messageStopped')}</Badge>}
                  </label>
                ))}
              </fieldset>
            );
          })}
        </div>

        {report && <MessageReport outcomes={report.outcomes} preview={!!report.dryRun} />}

        <div className="flex justify-end">
          {ready.length > 0
            ? <Button size="sm" onClick={() => send.mutate(false)} disabled={send.isPending}>{t('pages.misc.messageSendTo', { count: ready.length })}</Button>
            : <Button size="sm" onClick={() => send.mutate(true)} disabled={send.isPending || !text.trim() || tooLong || targets.length === 0}>{t('pages.misc.messagePreview')}</Button>}
        </div>
      </CardContent>
    </Card>
  );
}
