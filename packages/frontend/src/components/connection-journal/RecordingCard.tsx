import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { connectionJournalApi } from '@/api/connection-journal.api';
import { serversApi } from '@/api/servers.api';
import { reportBulk, settledOutcomes } from '@/components/shared/BulkResultDialog';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { useAllServers, useServers } from '@/hooks/use-servers';
import { errorReason } from '@/lib/ts-errors';
import { useServerStore } from '@/stores/server.store';

interface Connection { id: number; name: string; enabled: boolean; recordConnectionJournal: boolean }

/** "Record who joins" of the chosen connection, or of every one with "All servers", and how each is watched. The same switch as under Settings -> Connections. */
export function RecordingCard({ journalOn }: { journalOn: boolean }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const all = useAllServers();
  const { selectedConfigId, selectedSid } = useServerStore();
  const { data: servers, error } = useServers();
  const { data: tsStatus, error: statusError } = useQuery({
    queryKey: ['connection-journal', 'ts-status'],
    queryFn: connectionJournalApi.getTsStatus,
    // The state of the watching changes without anybody touching this page (a connection dropping, a login refused).
    refetchInterval: 10_000,
  });
  /** What waits for the confirmation: switching off also ends raid protection there. */
  const [turnOff, setTurnOff] = useState<Connection[] | null>(null);

  const record = useMutation({
    mutationFn: ({ targets, on }: { targets: Connection[]; on: boolean }) =>
      Promise.allSettled(targets.map((c) => serversApi.update(c.id, { recordConnectionJournal: on }))),
    onSuccess: (results, { targets, on }) => {
      setTurnOff(null);
      reportBulk(
        t('pages.connectionJournal.settings.watchedTitle'),
        t(on ? 'pages.connectionJournal.settings.recordingOn' : 'pages.connectionJournal.settings.recordingOff', { names: targets.map((c) => c.name).join(', ') }),
        settledOutcomes(targets, results, (err) => errorReason(err, t)),
      );
      void qc.invalidateQueries({ queryKey: ['servers'] });
      // Only the watch state: the settings form above would lose what is typed there and not saved yet.
      void qc.invalidateQueries({ queryKey: ['connection-journal', 'ts-status'] });
    },
  });

  const connections: Connection[] = (Array.isArray(servers) ? servers : []).filter((c: Connection) => all || c.id === selectedConfigId);
  const on = connections.filter((c) => c.recordConnectionJournal);
  const off = connections.filter((c) => !c.recordConnectionJournal);
  const statusOf = (id: number) => (tsStatus ?? []).filter((s) =>
    s.configId === id && (all || !selectedSid || s.virtualServerId === 0 || s.virtualServerId === Number(selectedSid)));

  return (
    <Card className="card-hero">
      <CardHeader>
        <CardTitle className="text-sm font-medium">{t('pages.connectionJournal.settings.watchedTitle')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">{t('pages.connectionJournal.settings.watchedDescription')}</p>
        {!journalOn && <p className="text-xs text-amber-800 dark:text-amber-500">{t('pages.connectionJournal.settings.journalOff')}</p>}
        {all && connections.length > 1 && (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={off.length === 0 || record.isPending} onClick={() => record.mutate({ targets: off, on: true })}>
              {t('pages.connectionJournal.settings.allOn')}
            </Button>
            <Button variant="outline" size="sm" disabled={on.length === 0 || record.isPending} onClick={() => setTurnOff(on)}>
              {t('pages.connectionJournal.settings.allOff')}
            </Button>
          </div>
        )}
        {error && !servers && <LoadError error={error} />}
        {servers && connections.length === 0 && <p className="text-xs">{t('pages.settings.serverAccess.noConnections')}</p>}
        {statusError && !tsStatus && <LoadError error={statusError} />}
        <ul className="space-y-1.5" data-testid="journal-watched">
          {connections.map((c) => (
            <li key={c.id} className="rounded-md border px-3 py-2 text-xs space-y-1" data-testid="journal-watched-row">
              <div className="flex items-center justify-between gap-3">
                <span className="min-w-0 break-words font-medium">{c.name}</span>
                <Switch
                  checked={c.recordConnectionJournal}
                  disabled={record.isPending}
                  aria-label={t('pages.connectionJournal.settings.recordOn', { name: c.name })}
                  onCheckedChange={(v) => (v ? record.mutate({ targets: [c], on: true }) : setTurnOff([c]))}
                />
              </div>
              {!c.enabled && <p className="text-muted-foreground">{t('pages.connectionJournal.settings.connectionDisabled')}</p>}
              {c.recordConnectionJournal && statusOf(c.id).map((s) => (
                <div key={s.virtualServerId} className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    {s.virtualServerId > 0 && (
                      <span className="text-muted-foreground">{t('pages.connectionJournal.ts.virtualServer', { id: s.virtualServerId })}</span>
                    )}
                    <Badge variant={s.mode === 'events' ? 'success' : s.mode === 'polling' ? 'secondary' : 'warning'}>
                      {t(`pages.connectionJournal.settings.mode.${s.mode}`)}
                    </Badge>
                    {s.virtualServerId > 0 && (
                      <span className="text-muted-foreground">{t('pages.connectionJournal.settings.openSessions', { count: s.openSessions })}</span>
                    )}
                  </div>
                  {s.problem && <p className="text-amber-800 dark:text-amber-500">{t(`pages.connectionJournal.settings.problem.${s.problem}`)}</p>}
                </div>
              ))}
            </li>
          ))}
        </ul>
      </CardContent>

      <ConfirmDialog
        open={turnOff !== null}
        onOpenChange={(open) => { if (!open) setTurnOff(null); }}
        title={t('pages.connectionJournal.settings.turnOffTitle')}
        description={t('pages.connectionJournal.settings.turnOffDescription', { names: (turnOff ?? []).map((c) => c.name).join(', ') })}
        confirmLabel={t('pages.connectionJournal.settings.turnOff')}
        destructive
        loading={record.isPending}
        onConfirm={() => { if (turnOff) record.mutate({ targets: turnOff, on: false }); }}
      />
    </Card>
  );
}
