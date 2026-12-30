import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { MessageSquare } from 'lucide-react';
import { toast } from 'sonner';
import { TEXT_MESSAGE_MAX_BYTES, utf8Length, type ServerMessageOutcome, type ServerMessageResult } from '@ts6/common';
import { serversApi } from '@/api/servers.api';
import { outcomeReason } from '@/components/shared/BulkResultDialog';
import { ServerTargets } from '@/components/shared/ServerTargets';
import { withTicks } from '@/components/shared/TickGroup';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { targetKey, useServerTargets } from '@/hooks/use-server-targets';
import { errorReason } from '@/lib/ts-errors';
import { useServerStore } from '@/stores/server.store';

const BADGE = { ok: 'success', skipped: 'warning', failed: 'destructive' } as const;
const PREVIEW_LABEL = { ok: 'pages.misc.messageWillSend', skipped: 'pages.misc.messageWillSkip', failed: 'pages.misc.messageCannot' } as const;
const RESULT_LABEL = { ok: 'pages.misc.messageDone', skipped: 'components.bulkResult.status.skipped', failed: 'components.bulkResult.status.failed' } as const;

/** What would happen, or happened, on each server. */
function MessageReport({ outcomes, preview }: { outcomes: ServerMessageOutcome[]; preview: boolean }) {
  const { t } = useTranslation();
  return (
    <ul className="max-h-60 space-y-2 overflow-y-auto text-sm" data-testid="message-report" aria-live="polite">
      {outcomes.map((o) => (
        <li key={targetKey(o.configId, o.sid)} className="flex flex-col gap-0.5 rounded border border-border p-2">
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
  const servers = useServerTargets();

  const [text, setText] = useState('');
  const [picked, setPicked] = useState(() => new Set([targetKey(selectedConfigId!, selectedSid!)]));
  const [report, setReport] = useState<ServerMessageResult | null>(null);
  const targets = servers.groups.flatMap((g) => g.servers).filter((s) => s.running && picked.has(s.key)).map(({ configId, sid }) => ({ configId, sid }));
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
        return setPicked(new Set(missed.map((o) => targetKey(o.configId, o.sid))));
      }
      toast.success(t('pages.misc.messageSentTo', { count: outcomes.length }));
      setText('');
    },
    onError: (err) => toast.error(t('pages.misc.messageSendFailed'), { description: errorReason(err, t) }),
  });

  // What was previewed must be what is sent, so any change asks for a new preview.
  const pick = (keys: string[], on: boolean) => {
    setPicked(withTicks(picked, keys, on));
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

        <ServerTargets list={servers} ticked={picked} onTick={pick} disabled={send.isPending} testId="message-servers" />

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
