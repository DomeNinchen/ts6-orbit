import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import { useBots, useCreateBot, useToggleBot, useFlowApprovals } from '@/hooks/use-bots';
import { useServerStore } from '@/stores/server.store';
import { useAllServers, useServerLabel } from '@/hooks/use-servers';
import { isOnServer } from '@/lib/server-scope';
import { botsApi } from '@/api/bots.api';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { EmptyState } from '@/components/shared/EmptyState';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Badge } from '@/components/ui/badge';
import { Bot, Plus, Pencil, Trash2, Play, Clock, AlertTriangle, LayoutTemplate, Download, Copy, BookmarkPlus, FileUp, ShieldAlert, ShieldCheck, Workflow, ClipboardCheck } from 'lucide-react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { UserSentence } from '@/components/shared/UserAvatar';
import { ServerPicker } from '@/components/shared/ServerPicker';
import { TemplateGallery } from '@/components/bots/TemplateGallery';
import { DuplicateFlowDialog, ExportTemplateDialog, ImportTemplateDialog } from '@/components/bots/FlowTemplateDialogs';
import { BotLogSettingsCard } from '@/components/bots/BotLogSettingsCard';
import { WebhookSettingsCard } from '@/components/bots/WebhookSettingsCard';
import { GlobalVariablesCard } from '@/components/bots/GlobalVariablesCard';
import { BotSecretsCard, secretErrorMessage } from '@/components/bots/BotSecretsCard';
import { useAuthStore } from '@/stores/auth.store';
import { toast } from 'sonner';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { timeAgo } from '@/lib/utils';
import { errorReason } from '@/lib/ts-errors';

export default function BotList() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { selectedConfigId, selectedSid } = useServerStore();
  const all = useAllServers();
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const maySecrets = useAuthStore((s) => s.can('secrets.manage'));
  const mayApprove = useAuthStore((s) => s.can('bots.approve'));
  const mayManage = useAuthStore((s) => s.can('bots.manage'));
  const pendingApprovals = useFlowApprovals({ enabled: mayApprove }).data?.pending.length ?? 0;
  const { data, isLoading, error } = useBots();
  const serverLabel = useServerLabel();
  const createBot = useCreateBot();
  const toggleBot = useToggleBot();
  const deleteBot = useMutation({ mutationFn: (id: number) => botsApi.delete(id), onSuccess: () => qc.invalidateQueries({ queryKey: ['bots'] }) });

  const [showCreate, setShowCreate] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [exportBot, setExportBot] = useState<{ id: number; serverConfigId: number; virtualServerId: number } | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [libraryBot, setLibraryBot] = useState<{ id: number; serverConfigId: number; virtualServerId: number } | null>(null);
  /** A template library entry being deployed through the import dialog (#556). */
  const [deploying, setDeploying] = useState<{ text: string; name: string } | null>(null);
  const [duplicateBot, setDuplicateBot] = useState<{ id: number; name: string; serverConfigId: number; virtualServerId: number } | null>(null);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newKind, setNewKind] = useState<'flow' | 'subflow'>('flow');

  /** Where a new flow goes while all servers are shown; starts at the last single server each time a dialog opens. */
  const [picked, setPicked] = useState<{ configId: number; sid: number } | null>(null);
  const target = (all && picked) || (selectedConfigId ? { configId: selectedConfigId, sid: Number(selectedSid) || 1 } : null);
  const targetPicker = all && target && <ServerPicker {...target} onChange={(configId, sid) => setPicked({ configId, sid })} />;
  const openWithTarget = (show: (open: boolean) => void) => { setPicked(null); show(true); };

  const [confirmDeletesId, setConfirmDeletesId] = useState<number | null>(null);
  const approveSubflow = useMutation({
    mutationFn: (id: number) => botsApi.approve(id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['bots'] }); toast.success(t('pages.botList.subflowApproved')); },
    onError: (err: any) => toast.error(errorReason(err, t)),
  });

  const allBots = Array.isArray(data) ? data : [];
  const bots = all ? allBots : allBots.filter((bot: any) => isOnServer(bot, selectedConfigId, selectedSid));

  const toggle = (id: number, enabled: boolean, confirmDeletes?: boolean) => toggleBot.mutate({ id, enabled, confirmDeletes }, {
    onSuccess: () => { setConfirmDeletesId(null); toast.success(enabled ? t('pages.botList.enabled') : t('pages.botList.disabled')); },
    onError: (err: any) => {
      const code = err?.response?.data?.code;
      // A flow that really deletes (dry run off) is switched on only after one more confirmation.
      if (code === 'CONFIRM_DELETES') return setConfirmDeletesId(id);
      if (code === 'SUBFLOW_NOT_APPROVED') return void toast.error(t('pages.botList.subflowNotApproved', { names: err.response.data.details }));
      toast.error(code === 'APPROVAL_REQUIRED' ? t('pages.botList.approvalRequired') : secretErrorMessage(t, err) ?? errorReason(err, t));
    },
  });

  if (isLoading) return <PageLoader />;
  if (error && !data) return <LoadError error={error} />;

  const handleCreate = () => {
    if (!target) {
      toast.error(t('pages.botList.selectServerFirst'));
      return;
    }
    // A new subflow starts with its Start node and one exit, so it can be called right away.
    const flowData = newKind === 'subflow'
      ? {
        nodes: [
          { id: 'start', type: 'subflow_start', label: t('pages.botEditor.nodeLabels.subflow_start'), config: { params: [] }, x: 80, y: 120 },
          { id: 'exit_done', type: 'subflow_exit', label: t('pages.botEditor.config.subflow.defaultExit'), config: { name: t('pages.botEditor.config.subflow.defaultExit'), values: [] }, x: 380, y: 120 },
        ],
        edges: [{ id: 'e_start_done', source: 'start', sourcePort: 'out', target: 'exit_done', targetPort: 'in' }],
      }
      : { nodes: [], edges: [] };
    createBot.mutate({ name: newName, description: newDesc, kind: newKind, serverConfigId: target.configId, virtualServerId: target.sid, flowData }, {
      onSuccess: (bot: any) => { toast.success(t('pages.botList.created')); setShowCreate(false); setNewName(''); setNewDesc(''); setNewKind('flow'); navigate(`/bots/${bot.id}`); },
      onError: (err) => toast.error(t('pages.botList.createFailed'), { description: errorReason(err, t) }),
    });
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">{t('nav.items.botFlows')}</h1>
        <div className="flex flex-wrap items-center gap-2">
          {mayApprove && (
            <Button variant="outline" size="sm" onClick={() => navigate('/bots/approvals')}>
              <ClipboardCheck className="h-4 w-4 mr-1" /> {t('nav.items.flowApprovals')}
              {pendingApprovals > 0 && <Badge variant="warning" className="ml-1.5 px-1.5">{pendingApprovals}</Badge>}
            </Button>
          )}
          {isAdmin && <Button variant="outline" size="sm" onClick={() => openWithTarget(setShowImport)}><FileUp className="h-4 w-4 mr-1" /> {t('components.flowTemplates.import')}</Button>}
          <Button variant="outline" size="sm" onClick={() => openWithTarget(setShowTemplates)}><LayoutTemplate className="h-4 w-4 mr-1" /> {t('pages.botList.fromTemplate')}</Button>
          <Button size="sm" onClick={() => openWithTarget(setShowCreate)}><Plus className="h-4 w-4 mr-1" /> {t('pages.botList.newBot')}</Button>
        </div>
      </div>

      {bots.length === 0 ? (
        <EmptyState
          icon={Bot}
          title={t(allBots.length ? 'pages.botList.noneHereTitle' : 'pages.botList.noneYetTitle')}
          description={t(allBots.length ? 'pages.botList.noneHereDescription' : 'pages.botList.noneYetDescription')}
        />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {bots.map((bot: any) => (
            <Card key={bot.id} className="card-hero group hover:border-primary/30 transition-colors">
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between">
                  <CardTitle className="text-sm font-medium truncate">{bot.name}</CardTitle>
                  <div className="flex items-center gap-2">
                    {/* A subflow is never switched on: it runs when a flow calls it. */}
                    {bot.kind !== 'subflow' && (
                      <Switch
                        checked={bot.enabled}
                        onCheckedChange={(enabled) => toggle(bot.id, enabled)}
                      />
                    )}
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-xs text-muted-foreground line-clamp-2">{bot.description || t('pages.botList.noDescription')}</p>

                <div className="flex items-center gap-2 flex-wrap">
                  {bot.kind === 'subflow' ? (
                    <Badge variant="outline" className="text-[10px] gap-1 border-sky-500/40 text-sky-800 dark:text-sky-300" title={t('pages.botList.subflowHint')}>
                      <Workflow className="h-3 w-3" aria-hidden /> {t('pages.botList.subflowBadge', { version: bot.version })}
                    </Badge>
                  ) : (
                    <Badge variant={bot.enabled ? 'success' : 'secondary'} className="text-[10px]">
                      {bot.enabled ? t('common.active') : t('common.inactive')}
                    </Badge>
                  )}
                  {bot.droppedLast24h > 0 && (
                    <Badge variant="warning" className="text-[10px] gap-1" title={t('pages.botList.droppedHint')}>
                      <AlertTriangle className="h-3 w-3" /> {t('pages.botList.dropped', { count: bot.droppedLast24h })}
                    </Badge>
                  )}
                  {bot.querySecretCalls > 0 && (
                    <Badge
                      variant="warning"
                      className="text-[10px] gap-1"
                      title={t('pages.botList.querySecretHint', { date: new Date(bot.querySecretLastAt).toLocaleString(i18n.language) })}
                    >
                      <AlertTriangle className="h-3 w-3" aria-hidden /> {t('pages.botList.querySecret', { count: bot.querySecretCalls })}
                    </Badge>
                  )}
                  {bot.serverConfigId && (
                    <Badge variant="outline" className="text-[10px] max-w-full" title={serverLabel(bot)}>
                      <span className="truncate">{serverLabel(bot)}</span>
                    </Badge>
                  )}
                  {bot.imported && !bot.approvedAt && (
                    <Badge variant="warning" className="text-[10px] gap-1" title={t(bot.kind === 'subflow' ? 'pages.botList.subflowApprovalHint' : 'pages.botList.approvalPendingHint')}>
                      <ShieldAlert className="h-3 w-3" aria-hidden /> {t('pages.botList.approvalPending')}
                    </Badge>
                  )}
                  {bot.imported && !bot.approvedAt && bot.kind === 'subflow' && isAdmin && (
                    <Button variant="outline" size="sm" className="h-6 px-2 text-[10px]" onClick={() => approveSubflow.mutate(bot.id)} disabled={approveSubflow.isPending}>
                      <ShieldCheck className="mr-1 h-3 w-3" aria-hidden /> {t('pages.botList.approveSubflow')}
                    </Button>
                  )}
                </div>
                {bot.imported && bot.approvedAt && (
                  <p className="text-[10px] text-muted-foreground flex items-center gap-1">
                    <ShieldCheck className="h-3 w-3" aria-hidden />
                    {bot.approvedBy
                      ? <span><UserSentence avatar={bot.userAvatar} name={bot.approvedBy} text={(user) => t('pages.botList.approvedBy', { user, date: new Date(bot.approvedAt).toLocaleDateString(i18n.language, { dateStyle: 'medium' }) })} /></span>
                      : t('pages.botList.approved')}
                  </p>
                )}

                {bot.updatedAt && (
                  <p className="text-[10px] text-muted-foreground flex items-center gap-1">
                    <Clock className="h-3 w-3" /> {t('pages.botList.updated', { time: timeAgo(new Date(bot.updatedAt).getTime() / 1000) })}
                  </p>
                )}

                <div className="flex items-center gap-1 pt-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
                  <Button variant="outline" size="sm" className="h-7 text-xs flex-1" onClick={() => navigate(`/bots/${bot.id}`)}>
                    <Pencil className="h-3 w-3 mr-1" /> {t('pages.botList.editFlow')}
                  </Button>
                  <Button variant="ghost" size="icon" className="h-7 w-7" title={t('components.flowTemplates.exportTitle')} aria-label={t('components.flowTemplates.exportTitle')} onClick={() => setExportBot(bot)}>
                    <Download className="h-3.5 w-3.5" />
                  </Button>
                  <Button variant="ghost" size="icon" className="h-7 w-7" title={t('components.flowLibrary.saveTitle')} aria-label={t('components.flowLibrary.saveTitle')} onClick={() => setLibraryBot(bot)}>
                    <BookmarkPlus className="h-3.5 w-3.5" />
                  </Button>
                  <Button variant="ghost" size="icon" className="h-7 w-7" title={t('components.flowTemplates.duplicate.button')} aria-label={t('components.flowTemplates.duplicate.button')} onClick={() => setDuplicateBot(bot)}>
                    <Copy className="h-3.5 w-3.5" />
                  </Button>
                  <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive hover:text-destructive focus-visible:ring-inset" onClick={() => setDeleteId(bot.id)}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {all && <p className="text-xs text-muted-foreground">{t('pages.botList.perServerHint')}</p>}
      {!all && selectedConfigId && <GlobalVariablesCard key={`variables-${selectedConfigId}:${selectedSid}`} configId={selectedConfigId} sid={selectedSid || 1} />}
      {!all && selectedConfigId && maySecrets && <BotSecretsCard key={`secrets-${selectedConfigId}:${selectedSid}`} configId={selectedConfigId} sid={selectedSid || 1} />}
      {isAdmin && <BotLogSettingsCard />}
      {isAdmin && <WebhookSettingsCard />}

      {/* Create Dialog */}
      <Dialog open={showCreate} onOpenChange={setShowCreate}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('pages.botList.newBotFlow')}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            {targetPicker}
            <div><Label className="text-xs">{t('common.name')}</Label><Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={t('pages.botList.namePlaceholder')} /></div>
            <div><Label className="text-xs">{t('common.description')}</Label><Input value={newDesc} onChange={(e) => setNewDesc(e.target.value)} placeholder={t('pages.botList.descriptionPlaceholder')} /></div>
            <div>
              <Label className="text-xs">{t('pages.botList.kindLabel')}</Label>
              <Select value={newKind} onValueChange={(v) => setNewKind(v === 'subflow' ? 'subflow' : 'flow')}>
                <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="flow">{t('pages.botList.kindFlow')}</SelectItem>
                  <SelectItem value="subflow">{t('pages.botList.kindSubflow')}</SelectItem>
                </SelectContent>
              </Select>
              {newKind === 'subflow' && <p className="mt-1 text-[11px] text-muted-foreground">{t('pages.botList.subflowHint')}</p>}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCreate(false)}>{t('common.cancel')}</Button>
            <Button onClick={handleCreate} disabled={!newName || !target || createBot.isPending}>{t('common.create')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Template Gallery */}
      <TemplateGallery
        open={showTemplates}
        onOpenChange={setShowTemplates}
        onSelect={(name, description, flowData) => {
          if (!target) {
            toast.error(t('pages.botList.selectServerFirst'));
            return;
          }
          createBot.mutate({ name, description, serverConfigId: target.configId, virtualServerId: target.sid, flowData }, {
            onSuccess: (bot: any) => { toast.success(t('pages.botList.createdFromTemplate', { name })); navigate(`/bots/${bot.id}`); },
            onError: (err) => toast.error(t('pages.botList.createFromTemplateFailed'), { description: errorReason(err, t) }),
          });
        }}
        target={targetPicker}
        onDeployLibrary={mayManage ? (file, name) => { setDeploying({ text: file, name }); setShowImport(true); } : undefined}
      />
      <ExportTemplateDialog library bot={libraryBot} onOpenChange={(open) => { if (!open) setLibraryBot(null); }} />

      <ExportTemplateDialog bot={exportBot} onOpenChange={(open) => { if (!open) setExportBot(null); }} />
      {duplicateBot && <DuplicateFlowDialog bot={duplicateBot} onClose={() => setDuplicateBot(null)} onOpen={(id) => navigate(`/bots/${id}`)} />}
      <ImportTemplateDialog
        open={showImport}
        onOpenChange={(open) => { setShowImport(open); if (!open) setDeploying(null); }}
        initial={deploying}
        serverConfigId={target?.configId ?? null}
        sid={target?.sid ?? 1}
        target={targetPicker}
        onImported={(id) => { qc.invalidateQueries({ queryKey: ['bots'] }); navigate(`/bots/${id}`); }}
      />

      <ConfirmDialog
        open={confirmDeletesId !== null}
        onOpenChange={() => setConfirmDeletesId(null)}
        title={t('pages.botList.confirmDeletesTitle')}
        description={t('pages.botList.confirmDeletesDescription')}
        confirmLabel={t('pages.botList.confirmDeletesConfirm')}
        loading={toggleBot.isPending}
        onConfirm={() => { if (confirmDeletesId !== null) toggle(confirmDeletesId, true, true); }}
        destructive
      />

      {/* Delete Confirm */}
      <ConfirmDialog
        open={deleteId !== null}
        onOpenChange={() => setDeleteId(null)}
        title={t('pages.botList.deleteTitle')}
        description={t('pages.botList.deleteDescription')}
        onConfirm={() => {
          if (deleteId) deleteBot.mutate(deleteId, {
            onSuccess: () => { toast.success(t('pages.botList.deleted')); setDeleteId(null); },
            // A subflow other flows still call is not deleted; the answer names them.
            onError: (err: any) => { toast.error(err?.response?.data?.code === 'SUBFLOW_IN_USE' ? t('pages.botList.subflowInUse', { names: err.response.data.error.match(/'[^']+'/g)?.join(', ') ?? '' }) : errorReason(err, t)); setDeleteId(null); },
          });
        }}
        destructive
      />
    </div>
  );
}
