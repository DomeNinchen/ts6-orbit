import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAllServers, useCreateVirtualServer, useSelectedServer, useServers, useVirtualServers } from '@/hooks/use-servers';
import { useServerStore } from '@/stores/server.store';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from '@/components/ui/dialog';
import { ServerHeading } from '@/components/dashboard/ServersOverview';
import { LoadError, LoadingSpinner, PageLoader } from '@/components/shared/LoadingSpinner';
import { EmptyState } from '@/components/shared/EmptyState';
import { formatUptime, cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { Server, Play, Square, Users, Clock, Plus, Power, Layers, Check, Trash2, AlertTriangle, DatabaseBackup } from 'lucide-react';
import { serversApi } from '@/api/servers.api';
import { errorReason } from '@/lib/ts-errors';
import type { VirtualServerDeleteResult } from '@ts6/common';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

function CounterTile({ icon: Icon, label, value, sub }: { icon: React.ElementType; label: string; value: string; sub?: string }) {
  return (
    <div className="flex items-center gap-3">
      <div className="h-9 w-9 rounded-md bg-primary/10 flex items-center justify-center shrink-0">
        <Icon className="h-4 w-4 text-primary" />
      </div>
      <div className="min-w-0">
        <p className="text-lg font-semibold font-mono-data leading-none">{value}</p>
        <p className="text-[11px] text-muted-foreground mt-1">{label}{sub && ` · ${sub}`}</p>
      </div>
    </div>
  );
}

/** What the manager did with its own data of the deleted server (only what there was). */
function DeleteCleanupList({ result }: { result: VirtualServerDeleteResult }) {
  const { t } = useTranslation();
  const c = result.cleanup;
  if (!c) return <p role="alert" className="text-sm text-destructive">{t('pages.virtualServers.cleanupFailed', { reason: result.cleanupError })}</p>;
  const lines = [
    c.accessGrants > 0 && t('pages.virtualServers.cleanupAccess', { count: c.accessGrants }),
    c.protectedGroups > 0 && t('pages.virtualServers.cleanupProtected', { count: c.protectedGroups }),
    c.temporaryGroups > 0 && t('pages.virtualServers.cleanupTempGroups', { count: c.temporaryGroups }),
    c.supportQueues > 0 && t('pages.virtualServers.cleanupQueues', { count: c.supportQueues }),
    c.tickets > 0 && t('pages.virtualServers.cleanupTickets', { count: c.tickets }),
    c.raidProtection && t('pages.virtualServers.cleanupRaid'),
    c.rankSystem && t('pages.virtualServers.cleanupRanks'),
    c.flowsDisabled.length > 0 && t('pages.virtualServers.cleanupFlows', { names: c.flowsDisabled.map((f) => f.name).join(', ') }),
  ].filter(Boolean) as string[];
  return (
    <div className="space-y-2 text-sm" data-testid="vs-delete-cleanup">
      {lines.length > 0 ? (
        <>
          <p>{t('pages.virtualServers.cleanupDone')}</p>
          <ul className="list-disc pl-5 space-y-1">{lines.map((l) => <li key={l}>{l}</li>)}</ul>
        </>
      ) : <p>{t('pages.virtualServers.cleanupNothing')}</p>}
      {c.widgets.length > 0 && (
        <p className="flex gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-amber-800 dark:text-amber-400">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <span>{t('pages.virtualServers.cleanupWidgets', { names: c.widgets.map((w) => w.name).join(', ') })}</span>
        </p>
      )}
      <p className="text-muted-foreground">{t('pages.virtualServers.cleanupHistory')}</p>
    </div>
  );
}

/** The virtual servers of one connection with everything that can be done to them. `connection` is its name, given only with "All servers". */
function ConnectionServers({ configId, connection }: { configId: number; connection?: string }) {
  const { t } = useTranslation();
  const { selectedConfigId, selectedSid, setServer, setSid } = useServerStore();
  const { hasWebQuery } = useSelectedServer(configId);
  const { data, isLoading, error } = useVirtualServers({ configId });
  const createVirtual = useCreateVirtualServer(configId);
  const qc = useQueryClient();

  const [showCreate, setShowCreate] = useState(false);
  const [form, setForm] = useState({ name: '', maxclients: 32, port: '', autostart: false });
  const [toDelete, setToDelete] = useState<{ sid: number; name: string } | null>(null);
  const [typedName, setTypedName] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [backupFailed, setBackupFailed] = useState<string | null>(null);
  const [deleteResult, setDeleteResult] = useState<VirtualServerDeleteResult | null>(null);

  const servers = useMemo(() => (Array.isArray(data) ? data : []), [data]);

  const counters = useMemo(() => {
    const online = servers.filter((s: any) => s.virtualserver_status === 'online').length;
    const offline = servers.length - online;
    const autostartServers = servers.filter((s: any) => Number(s.virtualserver_autostart) === 1);

    const totalSlots = servers.reduce((sum: number, s: any) => {
      const max = s.virtualserver_maxclients;
      return max != null ? sum + Number(max) : sum;
    }, 0);

    // TeamSpeak doesn't always report a stopped server's slot count - if any
    // autostart-enabled server currently has no determinable maxclients, the
    // autostart-slots total can't be trusted, so it's omitted entirely rather
    // than shown as an inaccurate partial sum.
    const autostartSlotsKnown = autostartServers.every((s: any) => s.virtualserver_maxclients != null);
    const autostartSlots = autostartSlotsKnown
      ? autostartServers.reduce((sum: number, s: any) => sum + Number(s.virtualserver_maxclients), 0)
      : null;

    return { online, offline, autostartCount: autostartServers.length, totalSlots, autostartSlots };
  }, [servers]);

  const all = connection !== undefined;
  const heading = all && (
    <div className="min-w-0"><ServerHeading server={{ configId, connection, sid: selectedConfigId === configId ? selectedSid : null, name: connection, state: 'unknown', stats: null }} /></div>
  );
  // On its own a connection without WebQuery never gets here (WebQueryRoute).
  if (!hasWebQuery) return <>{heading}<p className="text-sm text-muted-foreground">{t('pages.settings.connections.noWebQueryHint')}</p></>;
  if (isLoading) return heading ? <>{heading}<LoadingSpinner className="py-6" /></> : <PageLoader />;
  if (error && !data) return <>{heading}<LoadError error={error} /></>;

  const isSelectedServer = (sid: number | string) => selectedConfigId === configId && Number(selectedSid) === Number(sid);
  const onConnection = all && (
    <span className="mt-1 block break-words font-medium text-foreground">{t('pages.virtualServers.onConnection', { name: connection })}</span>
  );

  const handleStart = async (sid: number) => {
    try {
      await serversApi.startVirtual(configId, sid);
      toast.success(t('pages.virtualServers.started'));
      qc.invalidateQueries({ queryKey: ['virtual-servers'] });
    } catch (err) { toast.error(t('pages.virtualServers.startFailed'), { description: errorReason(err, t) }); }
  };

  const handleStop = async (sid: number) => {
    try {
      await serversApi.stopVirtual(configId, sid);
      toast.success(t('pages.virtualServers.stopped'));
      qc.invalidateQueries({ queryKey: ['virtual-servers'] });
    } catch (err) { toast.error(t('pages.virtualServers.stopFailed'), { description: errorReason(err, t) }); }
  };

  const closeDelete = () => {
    if (deleting) return;
    setToDelete(null); setTypedName(''); setBackupFailed(null); setDeleteResult(null);
  };

  const handleDelete = async (skipBackup = false) => {
    if (!toDelete) return;
    setDeleting(true);
    setBackupFailed(null);
    try {
      setDeleteResult(await serversApi.deleteVirtual(configId, toDelete.sid, skipBackup));
      toast.success(t('pages.virtualServers.deleted', { name: toDelete.name }));
      // The server selector then picks the first remaining server; the list it has still holds the deleted one.
      qc.setQueryData(['virtual-servers', configId], (old: any) => (Array.isArray(old) ? old.filter((v) => Number(v.virtualserver_id) !== toDelete.sid) : old));
      if (isSelectedServer(toDelete.sid)) setSid(null);
    } catch (err: any) {
      const code = err?.response?.data?.code;
      // Nothing was deleted; the dialog says why and offers to go on without the backup.
      if (code === 'BACKUP_FAILED') { setBackupFailed(err.response.data.details ?? err.response.data.error); return; }
      toast.error(t('pages.virtualServers.deleteFailed'), {
        description: code === 'SERVER_RUNNING' ? t('pages.virtualServers.deleteRunning')
          : code === 'SERVER_NOT_FOUND' ? t('pages.virtualServers.deleteNotFound')
            : code === 2568 ? t('pages.virtualServers.deleteNoPermission')
              : errorReason(err, t),
      });
      if (code === 'SERVER_NOT_FOUND') { setToDelete(null); setTypedName(''); setBackupFailed(null); }
    } finally {
      setDeleting(false);
      qc.invalidateQueries({ queryKey: ['virtual-servers'] });
    }
  };

  const handleCreate = () => {
    if (!form.name.trim()) return;
    const payload: Record<string, unknown> = {
      virtualserver_name: form.name,
      virtualserver_maxclients: form.maxclients,
      virtualserver_autostart: form.autostart ? 1 : 0,
    };
    if (form.port.trim()) payload.virtualserver_port = Number.parseInt(form.port, 10);

    createVirtual.mutate(payload, {
      onSuccess: () => {
        toast.success(t('pages.virtualServers.created'));
        setShowCreate(false);
        setForm({ name: '', maxclients: 32, port: '', autostart: false });
      },
      onError: (err: any) => toast.error(t('pages.virtualServers.createFailed'), { description: errorReason(err, t) }),
    });
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        {heading || <h1 className="text-xl font-semibold">{t('nav.items.virtualServers')}</h1>}
        <Button size="sm" onClick={() => setShowCreate(true)}>
          <Plus className="h-4 w-4 mr-1" /> {t('pages.virtualServers.createServer')}
        </Button>
      </div>

      <Card className="card-hero">
        <CardContent className="p-4 grid grid-cols-2 md:grid-cols-4 gap-4">
          <CounterTile icon={Server} label={t('pages.virtualServers.servers')} sub={t('pages.virtualServers.onlineOffline')} value={`${counters.online}+${counters.offline}`} />
          <CounterTile icon={Power} label={t('pages.virtualServers.autostarting')} value={String(counters.autostartCount)} />
          <CounterTile icon={Layers} label={t('pages.virtualServers.slots')} value={String(counters.totalSlots)} />
          <CounterTile icon={Layers} label={t('pages.virtualServers.autostartSlots')} value={counters.autostartSlots != null ? String(counters.autostartSlots) : '—'} />
        </CardContent>
      </Card>

      <TooltipProvider>
      <div className="grid gap-3">
        {servers.map((vs: any) => {
          const isSelected = isSelectedServer(vs.virtualserver_id);
          // "online virtual" = stopped, only held open for a query client (no voice clients); the backend stops it before deleting.
          const isStopped = vs.virtualserver_status === 'offline' || vs.virtualserver_status === 'online virtual';
          return (
            <Card
              key={vs.virtualserver_id}
              className={cn(
                'card-hero transition-colors',
                isSelected ? 'border-primary-text' : 'hover:border-primary/30',
              )}
            >
              <CardContent className="p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-4">
                    <div className="h-10 w-10 rounded-lg bg-muted flex items-center justify-center">
                      <Server className="h-5 w-5 text-muted-foreground" />
                    </div>
                    <div>
                      <div className={cn('flex items-center gap-2', all && 'flex-wrap')}>
                        <span className="font-medium">{vs.virtualserver_name}</span>
                        <Badge variant={vs.virtualserver_status === 'online' ? 'success' : 'secondary'} className="text-[10px]">
                          {vs.virtualserver_status?.toUpperCase()}
                        </Badge>
                        {isSelected && <Badge variant="outline" className="text-[10px] border-primary-text text-primary">{t('pages.virtualServers.selected')}</Badge>}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-1 text-xs text-muted-foreground">
                        <span className="font-mono-data">SID: {vs.virtualserver_id}</span>
                        <span className="font-mono-data">{t('pages.serverStats.port')}: {vs.virtualserver_port}</span>
                        {vs.virtualserver_status === 'online' && (
                          <>
                            <span className="flex items-center gap-1"><Users className="h-3 w-3" /> {vs.virtualserver_clientsonline - (vs.virtualserver_queryclientsonline || 0)}/{vs.virtualserver_maxclients}</span>
                            <span className="flex items-center gap-1"><Clock className="h-3 w-3" /> {formatUptime(vs.virtualserver_uptime || 0)}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {isSelected ? (
                      <Button variant="outline" size="sm" onClick={() => setSid(null)}>
                        {t('pages.virtualServers.deselect')}
                      </Button>
                    ) : (
                      <Button variant="outline" size="sm" onClick={() => setServer(configId, vs.virtualserver_id)}>
                        <Check className="h-3 w-3 mr-1" /> {t('common.select')}
                      </Button>
                    )}
                    {vs.virtualserver_status === 'online' ? (
                      <Button variant="outline" size="sm" onClick={() => handleStop(vs.virtualserver_id)}>
                        <Square className="h-3 w-3 mr-1" /> {t('pages.virtualServers.stop')}
                      </Button>
                    ) : (
                      <Button size="sm" onClick={() => handleStart(vs.virtualserver_id)}>
                        <Play className="h-3 w-3 mr-1" /> {t('pages.virtualServers.start')}
                      </Button>
                    )}
                    {!isStopped ? (
                      // TeamSpeak deletes only a stopped server; the wrapper keeps the hint reachable by keyboard and hover.
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span tabIndex={0} aria-label={t('pages.virtualServers.deleteStopFirst')} data-testid={`vs-delete-${configId}-${vs.virtualserver_id}`}>
                            <Button variant="outline" size="sm" disabled className="pointer-events-none">
                              <Trash2 className="h-3 w-3 mr-1" /> {t('common.delete')}
                            </Button>
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>{t('pages.virtualServers.deleteStopFirst')}</TooltipContent>
                      </Tooltip>
                    ) : (
                      <Button
                        variant="outline" size="sm" data-testid={`vs-delete-${configId}-${vs.virtualserver_id}`}
                        className="text-destructive hover:text-destructive"
                        onClick={() => setToDelete({ sid: Number(vs.virtualserver_id), name: String(vs.virtualserver_name ?? '') })}
                      >
                        <Trash2 className="h-3 w-3 mr-1" /> {t('common.delete')}
                      </Button>
                    )}
                  </div>
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>
      </TooltipProvider>

      {/* Delete: only for a stopped server, the server's name typed in. */}
      <Dialog open={toDelete !== null} onOpenChange={(v) => { if (!v) closeDelete(); }}>
        <DialogContent>
          {deleteResult ? (
            <>
              <DialogHeader>
                <DialogTitle>{t('pages.virtualServers.deleted', { name: toDelete?.name })}</DialogTitle>
                <DialogDescription>
                  {deleteResult.backup ? t('pages.virtualServers.deleteResultBackup', { name: deleteResult.backup }) : t('pages.virtualServers.deleteResultNoBackup')}
                  {onConnection}
                </DialogDescription>
              </DialogHeader>
              <DeleteCleanupList result={deleteResult} />
              <DialogFooter>
                <Button onClick={closeDelete} data-testid="vs-delete-close">{t('common.close')}</Button>
              </DialogFooter>
            </>
          ) : (<>
          <DialogHeader>
            <DialogTitle>{t('pages.virtualServers.deleteDialogTitle')}</DialogTitle>
            <DialogDescription>{t('pages.virtualServers.deleteDialogDescription', { name: toDelete?.name, sid: toDelete?.sid })}{onConnection}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <p>{t('pages.virtualServers.deleteWhatGoes')}</p>
            <p className="flex items-start gap-2">
              <DatabaseBackup className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              <span>{t('components.backupStep.auto')}</span>
            </p>
            <p className="text-muted-foreground">{t('pages.virtualServers.deleteSnapshotNote')}</p>
            <p className="text-muted-foreground">{t('pages.virtualServers.deleteManagerData')}</p>
            {(toDelete?.sid === 1 || servers.length === 1) && (
              <div className="flex gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-destructive" data-testid="vs-delete-warning">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  {servers.length === 1 && <p>{t('pages.virtualServers.deleteLastWarning')}</p>}
                  {toDelete?.sid === 1 && <p>{t('pages.virtualServers.deleteFirstWarning')}</p>}
                </div>
              </div>
            )}
            <div>
              <Label htmlFor="vs-delete-confirm-name" className="text-xs">{t('pages.virtualServers.deleteTypeName', { name: toDelete?.name })}</Label>
              <Input id="vs-delete-confirm-name" value={typedName} onChange={(e) => setTypedName(e.target.value)} autoComplete="off" autoFocus data-testid="vs-delete-confirm-name" />
            </div>
            {backupFailed && (
              <div role="alert" className="space-y-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive" data-testid="vs-delete-backup-failed">
                <p>{t('components.backupStep.failed', { reason: backupFailed })}</p>
                <Button type="button" size="sm" variant="destructive" onClick={() => void handleDelete(true)} disabled={deleting} data-testid="vs-delete-skip-backup">
                  {t('components.backupStep.skip')}
                </Button>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={closeDelete} disabled={deleting}>{t('common.cancel')}</Button>
            <Button
              variant="destructive" onClick={() => void handleDelete()} data-testid="vs-delete-confirm"
              disabled={!toDelete || typedName.trim() !== toDelete.name.trim() || deleting}
            >
              {deleting ? t('components.confirmDialog.processing') : t('pages.virtualServers.deleteConfirm')}
            </Button>
          </DialogFooter>
          </>)}
        </DialogContent>
      </Dialog>

      {/* Create Server Dialog */}
      <Dialog open={showCreate} onOpenChange={setShowCreate}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('pages.virtualServers.createDialogTitle')}</DialogTitle>
            <DialogDescription>{t('pages.virtualServers.createDialogDescription')}{onConnection}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label className="text-xs">{t('common.name')}</Label>
              <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder={t('pages.virtualServers.namePlaceholder')} autoFocus />
            </div>
            <div>
              <Label className="text-xs">{t('pages.serverStats.slots')}</Label>
              <Input type="number" min={1} value={form.maxclients} onChange={(e) => setForm({ ...form, maxclients: Number.parseInt(e.target.value) || 1 })} />
            </div>
            <div>
              <Label className="text-xs">{t('pages.virtualServers.portOptional')}</Label>
              <Input type="number" value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value })} placeholder={t('pages.virtualServers.portPlaceholder')} />
            </div>
            <div className="flex items-center gap-2">
              <Switch checked={form.autostart} onCheckedChange={(v) => setForm({ ...form, autostart: v })} />
              <Label className="text-xs">{t('pages.virtualServers.autostartWithInstance')}</Label>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCreate(false)}>{t('common.cancel')}</Button>
            <Button onClick={handleCreate} disabled={!form.name.trim() || createVirtual.isPending}>
              {createVirtual.isPending ? t('common.creating') : t('common.create')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function VirtualServers() {
  const { t } = useTranslation();
  const all = useAllServers();
  const { selectedConfigId } = useServerStore();
  const { data: connections, error } = useServers();

  const none = <EmptyState icon={Server} title={t('pages.noServerSelected')} />;
  if (!all) return selectedConfigId ? <ConnectionServers key={selectedConfigId} configId={selectedConfigId} /> : none;
  // Why there is no list stands above the page (ServerListError).
  if (!Array.isArray(connections)) return error ? null : <PageLoader />;
  if (connections.length === 0) return none;
  return (
    <div className="space-y-5">
      <h1 className="text-xl font-semibold">{t('nav.items.virtualServers')}</h1>
      <div className="space-y-5 lounge:space-y-12">
        {connections.map((c: { id: number; name: string }) => (
          <Card key={c.id}>
            <CardContent className="space-y-4 p-4 sm:p-5 lounge:px-0 lounge:pb-0 lounge:pt-4">
              <ConnectionServers configId={c.id} connection={c.name} />
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}
