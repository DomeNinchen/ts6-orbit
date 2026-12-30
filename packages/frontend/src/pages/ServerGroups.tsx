import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { normalizeIconId } from '@ts6/common';
import { IconImage } from '@/components/icons/IconImage';
import { useAddressTarget, revealSearchTarget } from '@/lib/search-target';
import {
  useServerGroups, useServerGroupMembers, useCreateServerGroup, useDeleteServerGroup,
  useAddServerGroupMember, useRemoveServerGroupMember, useTemporaryGroups,
} from '@/hooks/use-groups';
import {
  TemporaryGroupsPanel, TempChangeDialog, TempEntryActions, TempGrantDialog, formatTempDate, useTempEndActions,
} from '@/components/temporary-groups/TemporaryGroups';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { TemporaryGroupEntry } from '@ts6/common';
import { useClientDatabase } from '@/hooks/use-clients';
import { permissionsApi } from '@/api/permissions.api';
import { useServerStore } from '@/stores/server.store';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { HeightArea, HeightSelect } from '@/components/shared/AreaHeight';
import { useUserSettings } from '@/hooks/use-user-settings';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { BackupStep, useBackupStep } from '@/components/shared/BackupStep';
import { useRestoreLink } from '@/components/snapshot/use-restore-link';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { EmptyState } from '@/components/shared/EmptyState';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';
import { errorReason, memberErrorReason } from '@/lib/ts-errors';
import { reportBulk, settledOutcomes } from '@/components/shared/BulkResultDialog';
import { Shield, ShieldCheck, Plus, Trash2, Users, ChevronRight, UserPlus, X, Search, Download, Upload, Clock } from 'lucide-react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { groupsApi } from '@/api/groups.api';
import { useAuthStore } from '@/stores/auth.store';
import { Switch } from '@/components/ui/switch';
import { toast } from 'sonner';
import { toastError } from '@/lib/toast-error';
import { brokenGroup } from '@/lib/group-import';

export default function ServerGroups() {
  const { t } = useTranslation();
  const { selectedConfigId, selectedSid } = useServerStore();
  const { data, isLoading, error } = useServerGroups();
  const createGroup = useCreateServerGroup();
  const deleteGroup = useDeleteServerGroup();
  const addMember = useAddServerGroupMember();
  const removeMember = useRemoveServerGroupMember();
  const [selectedGroup, setSelectedGroup] = useState<number | null>(null);
  const { data: members, error: membersError } = useServerGroupMembers(selectedGroup);
  const [showCreate, setShowCreate] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ sgid: number; name: string } | null>(null);
  const [newName, setNewName] = useState('');
  const [showAddMember, setShowAddMember] = useState(false);
  const [memberSearch, setMemberSearch] = useState('');
  const { data: dbClients, error: dbClientsError } = useClientDatabase();
  const [checkedIds, setCheckedIds] = useState<Set<number>>(new Set());
  const isAdmin = useAuthStore((s) => s.isAdmin());
  const queryClient = useQueryClient();
  // Groups whose members non-admins may not kick, ban or move (admins mark them here).
  const { data: protectedSgids, error: protectedError } = useQuery({
    queryKey: ['protected-server-groups', selectedConfigId, selectedSid],
    queryFn: () => groupsApi.protectedServerGroups(selectedConfigId!, selectedSid!),
    enabled: !!selectedConfigId && !!selectedSid,
  });
  const protectedSet = useMemo(() => new Set(protectedSgids ?? []), [protectedSgids]);
  const setProtected = useMutation({
    mutationFn: ({ sgid, value }: { sgid: number; value: boolean }) => groupsApi.setServerGroupProtected(selectedConfigId!, selectedSid!, sgid, value),
    onSuccess: (_d, { value }) => {
      toast.success(t(value ? 'pages.serverGroups.protectedOn' : 'pages.serverGroups.protectedOff'));
      queryClient.invalidateQueries({ queryKey: ['protected-server-groups', selectedConfigId, selectedSid] });
      queryClient.invalidateQueries({ queryKey: ['protected-groups-summary'] }); // the role preview's warning
    },
    onError: (err: any) => toast.error(t('pages.serverGroups.protectedFailed'), { description: errorReason(err, t) }),
  });
  const [showBulkDelete, setShowBulkDelete] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);

  // Temporary memberships (R13): a deadline per member of the selected group.
  const [tab, setTab] = useState<'groups' | 'temporary'>('groups');
  // Same right as the members list; without it the tab and the deadlines stay hidden.
  const canManageMembers = useAuthStore((s) => s.can('groups.members'));
  const { data: tempEntries } = useTemporaryGroups('open', canManageMembers);
  // The job removes members by itself: when the list of deadlines changes, the member lists may have too.
  // (Query results keep their identity while nothing changed, so this runs only on a real change.)
  useEffect(() => {
    if (tempEntries) queryClient.invalidateQueries({ queryKey: ['server-group-members', selectedConfigId, selectedSid] });
  }, [tempEntries, queryClient, selectedConfigId, selectedSid]);
  // ?sgid= from the global search selects that group, as a click on it would. It waits for the
  // user's settings: they set the list's height, and a later change would move the group out of view.
  const { isFetched: settingsFetched } = useUserSettings();
  useAddressTarget('sgid', settingsFetched && Array.isArray(data), (sgid) => {
    const group = (data as any[]).find((g) => String(g.sgid) === sgid);
    if (!group) return;
    setTab('groups');
    setSelectedGroup(group.sgid);
    revealSearchTarget(`sgroup-${group.sgid}`);
  });
  const tempByMember = useMemo(
    () => new Map((tempEntries ?? []).map((e) => [`${e.sgid}:${e.cldbid}`, e])),
    [tempEntries],
  );
  const [grantTarget, setGrantTarget] = useState<Parameters<typeof TempGrantDialog>[0]['target']>(null);
  const [changingTemp, setChangingTemp] = useState<TemporaryGroupEntry | null>(null);
  const tempEnd = useTempEndActions();

  const toggleChecked = (sgid: number) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      next.has(sgid) ? next.delete(sgid) : next.add(sgid);
      return next;
    });
  };

  // Both delete dialogs back up first (R9); the parallel deletes then share that one backup.
  const deleteBackup = useBackupStep('groups', 1, !!deleteTarget || showBulkDelete);
  const restoreLink = useRestoreLink();
  const runDelete = (skipBackup: boolean) => {
    if (!deleteTarget) return;
    deleteGroup.mutate({ sgid: deleteTarget.sgid, skipBackup }, {
      onSuccess: (res) => {
        toast.success(t('pages.serverGroups.groupDeleted'), restoreLink([res], [`serverGroup:${deleteTarget.sgid}`]));
        setDeleteTarget(null); setSelectedGroup(null);
      },
      onError: (err) => { if (!deleteBackup.caught(err, runDelete)) toast.error(errorReason(err, t)); },
    });
  };

  const runBulkDelete = async (skipBackup: boolean) => {
    setBulkDeleting(true);
    const targets = [...checkedIds].map((sgid) => ({ id: sgid, name: (Array.isArray(data) ? data : []).find((g: any) => Number(g.sgid) === sgid)?.name ?? `#${sgid}` }));
    const results = await Promise.allSettled(targets.map((g) => deleteGroup.mutateAsync({ sgid: g.id, skipBackup })));
    setBulkDeleting(false);
    setShowBulkDelete(false);
    reportBulk(t('pages.serverGroups.deleteSelected'), t('pages.serverGroups.bulkDeleteSuccess', { count: results.length }),
      settledOutcomes(targets, results, (err) => errorReason(err, t)),
      restoreLink(results.map((r) => (r.status === 'fulfilled' ? r.value : undefined)), targets.map((g) => `serverGroup:${g.id}`)));
    if (checkedIds.has(selectedGroup!)) setSelectedGroup(null);
    setCheckedIds(new Set());
  };

  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleExport = async () => {
    if (!selectedConfigId || !selectedSid) return;
    setExporting(true);
    try {
      const targets = groups.filter((g: any) => checkedIds.has(g.sgid));
      const exported = await Promise.all(targets.map(async (g: any) => {
        const perms = await permissionsApi.serverGroupPerms(selectedConfigId, selectedSid, g.sgid);
        return {
          name: g.name,
          type: Number(g.type),
          permissions: (Array.isArray(perms) ? perms : []).map((p: any) => ({
            permsid: p.permsid, permvalue: Number(p.permvalue) || 0,
            permnegated: Number(p.permnegated) || 0, permskip: Number(p.permskip) || 0,
          })),
        };
      }));
      const payload = { format: 'ts6manager-group-export', version: 1, groupType: 'server', exportedAt: new Date().toISOString(), groups: exported };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `server-groups-export-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success(t('pages.serverGroups.exportedCount', { count: exported.length }));
    } catch (err) {
      toast.error(t('pages.serverGroups.exportFailed'), { description: errorReason(err, t) });
    } finally {
      setExporting(false);
    }
  };

  const handleImportFile = async (file: File) => {
    if (!selectedConfigId || !selectedSid) return;
    setImporting(true);
    try {
      let payload: any;
      try {
        payload = JSON.parse(await file.text());
      } catch {
        toast.error(t('pages.serverGroups.invalidJson'));
        return;
      }
      if (payload?.format !== 'ts6manager-group-export' || !Array.isArray(payload.groups)) {
        toast.error(t('pages.serverGroups.notValidGroupExport'));
        return;
      }
      if (payload.groupType !== 'server') {
        toast.error(payload.groupType === 'channel'
          ? t('pages.serverGroups.wrongExportTypeChannel')
          : t('pages.serverGroups.notValidServerExport'));
        return;
      }
      if (payload.groups.length === 0) {
        toast.error(t('pages.serverGroups.emptyExportFile'));
        return;
      }
      const broken = brokenGroup(payload.groups);
      if (broken) {
        toast.error(broken.name === undefined
          ? t('pages.serverGroups.importGroupWithoutName', { number: broken.number })
          : t('pages.serverGroups.importPermissionsNoList', { name: broken.name }));
        return;
      }

      let imported = 0;
      let permCount = 0;
      let permFailed = 0;
      const skipped: string[] = [];
      for (const g of payload.groups) {
        let sgid: number;
        try {
          const created = await createGroup.mutateAsync(g.name);
          sgid = Number(created?.[0]?.sgid ?? created?.sgid);
        } catch (err) {
          skipped.push(`"${g.name}" (${errorReason(err, t)})`);
          continue;
        }
        imported++;
        for (const p of g.permissions || []) {
          try {
            await permissionsApi.addServerGroupPerm(selectedConfigId, selectedSid, sgid, p);
            permCount++;
          } catch {
            permFailed++;
          }
        }
      }

      if (imported === 0) {
        toast.error(t('pages.serverGroups.importFailed', { reason: skipped[0] || t('pages.serverGroups.importFailedNoGroups') }));
        return;
      }
      let msg = t('pages.serverGroups.importSummary', { imported, total: payload.groups.length, permCount });
      if (permFailed > 0) msg += t('pages.serverGroups.importPermSkipped', { count: permFailed });
      if (skipped.length > 0) msg += t('pages.serverGroups.importSkippedList', { list: skipped.join(', ') });
      if (skipped.length > 0 || permFailed > 0) toast.warning(msg);
      else toast.success(msg);
    } catch (err) {
      toastError(err);
    } finally {
      setImporting(false);
    }
  };

  const memberCldbids = useMemo(
    () => new Set((Array.isArray(members) ? members : []).map((m: any) => String(m.cldbid))),
    [members],
  );

  const filteredDbClients = useMemo(() => {
    const list = Array.isArray(dbClients) ? dbClients : [];
    const q = memberSearch.trim().toLowerCase();
    return list
      .filter((c: any) => !memberCldbids.has(String(c.cldbid)))
      .filter((c: any) => !q || String(c.client_nickname || '').toLowerCase().includes(q))
      .slice(0, 50);
  }, [dbClients, memberSearch, memberCldbids]);

  if (!selectedConfigId || !selectedSid) return <EmptyState icon={Shield} title={t('pages.noServerSelected')} />;
  if (isLoading) return <PageLoader />;
  if (error && !data) return <LoadError error={error} />;

  const groups = Array.isArray(data) ? data : [];
  const selectedGroupName = groups.find((g: any) => Number(g.sgid) === Number(selectedGroup))?.name ?? `#${selectedGroup}`;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h1 className="text-xl font-semibold">{t('nav.items.serverGroups')}</h1>
          {/* Makes room for the bulk buttons, so ticking a group does not move the list. */}
          {tab === 'groups' && checkedIds.size === 0 && <HeightSelect settingKey="serverGroupsHeight" />}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {checkedIds.size > 0 && (
            <>
              <Badge variant="secondary" className="font-mono-data">{t('pages.serverGroups.selectedCount', { count: checkedIds.size })}</Badge>
              <Button variant="outline" size="sm" onClick={handleExport} disabled={exporting}>
                <Download className="h-3.5 w-3.5 mr-1" /> {t('pages.serverGroups.exportSelected')}
              </Button>
              <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={() => setShowBulkDelete(true)}>
                <Trash2 className="h-3.5 w-3.5 mr-1" /> {t('pages.serverGroups.deleteSelected')}
              </Button>
            </>
          )}
          <Button variant="outline" size="sm" onClick={() => fileInputRef.current?.click()} disabled={importing}>
            <Upload className="h-3.5 w-3.5 mr-1" /> {t('pages.serverGroups.import')}
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json"
            className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void handleImportFile(f); e.target.value = ''; }}
          />
          <Button size="sm" onClick={() => setShowCreate(true)}>
            <Plus className="h-4 w-4 mr-1" /> {t('pages.serverGroups.createGroup')}
          </Button>
        </div>
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as 'groups' | 'temporary')}>
        <TabsList className={canManageMembers ? undefined : 'hidden'}>
          <TabsTrigger value="groups">{t('pages.temporaryGroups.tabs.groups')}</TabsTrigger>
          <TabsTrigger value="temporary" data-testid="temp-groups-tab">
            {t('pages.temporaryGroups.tabs.temporary')}
            {(tempEntries?.length ?? 0) > 0 && <Badge variant="secondary" className="ml-1.5 text-[10px] font-mono-data">{tempEntries!.length}</Badge>}
          </TabsTrigger>
        </TabsList>
        {canManageMembers && (
          <TabsContent value="temporary" className="mt-4">
            <TemporaryGroupsPanel groups={groups} />
          </TabsContent>
        )}
        <TabsContent value="groups" className="mt-4">
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Group List */}
        <Card className="card-hero lg:col-span-1">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">{t('pages.serverGroups.groupsHeading', { count: groups.length })}</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <HeightArea settingKey="serverGroupsHeight" flush>
              <div className="p-2 space-y-0.5">
                {groups.map((g: any) => (
                  <div
                    key={g.sgid}
                    data-search-target={`sgroup-${g.sgid}`}
                    onClick={() => setSelectedGroup(g.sgid)}
                    className={cn(
                      'flex items-center justify-between w-full rounded-md px-3 py-2 text-sm transition-colors text-left cursor-pointer',
                      selectedGroup === g.sgid ? 'bg-primary/10 text-primary shadow-[inset_2px_0_0_var(--color-primary-text)]' : 'hover:bg-muted/50',
                    )}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Checkbox
                        checked={checkedIds.has(g.sgid)}
                        onCheckedChange={() => toggleChecked(g.sgid)}
                        onClick={(e) => e.stopPropagation()}
                        aria-label={t('pages.serverGroups.selectForBulkDelete')}
                      />
                      {protectedSet.has(Number(g.sgid)) ? (
                        <span title={t('pages.serverGroups.protectedBadge')} className="shrink-0" data-testid="group-protected-icon">
                          <ShieldCheck className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400" aria-label={t('pages.serverGroups.protectedBadge')} />
                        </span>
                      ) : (
                        <Shield className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span className="truncate">{g.name}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <IconImage iconId={normalizeIconId(g.iconid)} size={16} alt={t('pages.serverGroups.iconAlt', { name: g.name })} />
                      <Badge variant="secondary" className="text-[10px] font-mono-data">{g.sgid}</Badge>
                      <ChevronRight className="h-3 w-3 text-muted-foreground" />
                    </div>
                  </div>
                ))}
              </div>
            </HeightArea>
          </CardContent>
        </Card>

        {/* Members */}
        <Card className="card-hero lg:col-span-2">
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
                <Users className="h-4 w-4 text-primary" />
                {t('pages.serverGroups.members')}
                {selectedGroup && <Badge variant="default" className="font-mono-data text-[10px]">{t('pages.serverGroups.sgidLabel', { id: selectedGroup })}</Badge>}
              </CardTitle>
              {selectedGroup && (
                <div className="flex flex-wrap items-center gap-2">
                  {isAdmin && (
                    <label className="flex items-center gap-1.5 text-xs" title={t('pages.serverGroups.protectedHint')}>
                      <Switch
                        // TeamSpeak hands group ids out as strings; the protected list holds numbers.
                        checked={protectedSet.has(Number(selectedGroup))}
                        disabled={setProtected.isPending || protectedSgids === undefined}
                        onCheckedChange={(value) => setProtected.mutate({ sgid: Number(selectedGroup), value })}
                        data-testid="group-protected-switch"
                      />
                      {t('pages.serverGroups.protectedLabel')}
                    </label>
                  )}
                  <Button variant="outline" size="sm" onClick={() => { setMemberSearch(''); setShowAddMember(true); }}>
                    <UserPlus className="h-3 w-3 mr-1" /> {t('pages.serverGroups.addMember')}
                  </Button>
                  <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={() => {
                    const g = groups.find((g: any) => g.sgid === selectedGroup);
                    if (g) setDeleteTarget({ sgid: g.sgid, name: g.name });
                  }}>
                    <Trash2 className="h-3 w-3 mr-1" /> {t('pages.serverGroups.deleteGroup')}
                  </Button>
                </div>
              )}
            </div>
          </CardHeader>
          <CardContent>
            {isAdmin && protectedError && !protectedSgids && <LoadError error={protectedError} />}
            {!selectedGroup ? (
              <p className="text-sm text-muted-foreground text-center py-12">{t('pages.serverGroups.selectGroupHint')}</p>
            ) : (
              <HeightArea settingKey="serverGroupsHeight">
                <div className="space-y-1">
                  {Array.isArray(members) && members.length > 0 ? (
                    members.map((m: any, i: number) => {
                      const temp = tempByMember.get(`${Number(selectedGroup)}:${Number(m.cldbid)}`);
                      const memberName = m.client_nickname || t('pages.serverGroups.dbidLabel', { id: m.cldbid });
                      return (
                      <div key={i} className="flex flex-wrap items-center justify-between gap-2 rounded-md px-3 py-2 hover:bg-muted/30 transition-colors group">
                        <div className="flex flex-wrap items-center gap-2">
                          <div className="h-6 w-6 rounded-full bg-primary/10 flex items-center justify-center text-[10px] font-mono-data text-primary">
                            {m.client_nickname?.[0]?.toUpperCase() || '?'}
                          </div>
                          <span className="text-sm">{memberName}</span>
                          {temp && (
                            <Badge variant={temp.state === 'active' ? 'warning' : 'destructive'} className="gap-1" data-testid="temp-member-badge">
                              <Clock className="h-3 w-3" />
                              {t('pages.temporaryGroups.until', { date: formatTempDate(temp.expiresAt) })}
                            </Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {temp ? (
                            <TempEntryActions entry={temp} groupName={selectedGroupName} onChange={setChangingTemp} onEnd={tempEnd.ask} />
                          ) : (
                            <Button
                              size="sm" variant="ghost" className="h-7 text-xs"
                              onClick={() => setGrantTarget({ sgid: Number(selectedGroup), groupName: selectedGroupName, cldbid: Number(m.cldbid), clientName: memberName, setDeadline: true })}
                            >
                              <Clock className="h-3 w-3 mr-1" /> {t('pages.temporaryGroups.setDeadline')}
                            </Button>
                          )}
                          <span className="text-xs text-muted-foreground font-mono-data">{t('pages.serverGroups.dbidLabel', { id: m.cldbid })}</span>
                          <button
                            className="p-0.5 rounded-sm opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity hover:bg-destructive/10 text-muted-foreground hover:text-destructive"
                            title={t('pages.serverGroups.removeFromGroup')}
                            onClick={() => {
                              if (!selectedGroup) return;
                              removeMember.mutate({ sgid: selectedGroup, cldbid: Number(m.cldbid) }, {
                                onSuccess: () => toast.success(t('pages.serverGroups.memberRemoved')),
                                onError: (err) => toast.error(t('pages.serverGroups.memberRemoveFailed'), { description: memberErrorReason(err, t) }),
                              });
                            }}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                      );
                    })
                  ) : membersError && !members ? (
                    <LoadError error={membersError} />
                  ) : (
                    <p className="text-sm text-muted-foreground text-center py-8">{t('pages.serverGroups.noMembers')}</p>
                  )}
                </div>
              </HeightArea>
            )}
          </CardContent>
        </Card>
      </div>
        </TabsContent>
      </Tabs>

      <TempGrantDialog target={grantTarget} onClose={() => setGrantTarget(null)} />
      <TempChangeDialog entry={changingTemp} groupName={selectedGroupName} onClose={() => setChangingTemp(null)} />
      {tempEnd.dialog}

      <Dialog open={showAddMember} onOpenChange={setShowAddMember}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('pages.serverGroups.addMember')}</DialogTitle></DialogHeader>
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              value={memberSearch}
              onChange={(e) => setMemberSearch(e.target.value)}
              placeholder={t('pages.serverGroups.searchClientsPlaceholder')}
              className="pl-8 h-9"
              autoFocus
            />
          </div>
          <ScrollArea className="h-[320px]">
            <div className="space-y-0.5 pr-2">
              {filteredDbClients.length > 0 ? (
                filteredDbClients.map((c: any) => (
                  <div key={c.cldbid} className="flex items-center justify-between rounded-md px-3 py-2 hover:bg-muted/30 transition-colors">
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="h-6 w-6 rounded-full bg-primary/10 flex items-center justify-center text-[10px] font-mono-data text-primary shrink-0">
                        {c.client_nickname?.[0]?.toUpperCase() || '?'}
                      </div>
                      <span className="text-sm truncate">{c.client_nickname || t('pages.serverGroups.dbidLabel', { id: c.cldbid })}</span>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs shrink-0"
                      disabled={addMember.isPending}
                      onClick={() => {
                        if (!selectedGroup) return;
                        addMember.mutate({ sgid: selectedGroup, cldbid: Number(c.cldbid) }, {
                          onSuccess: () => toast.success(t('pages.serverGroups.added', { name: c.client_nickname || t('pages.serverGroups.genericClient') })),
                          onError: (err) => toast.error(t('pages.serverGroups.addMemberFailed'), { description: memberErrorReason(err, t) }),
                        });
                      }}
                    >
                      <Plus className="h-3 w-3 mr-1" /> {t('common.add')}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs shrink-0 ml-1"
                      onClick={() => {
                        if (!selectedGroup) return;
                        setShowAddMember(false);
                        setGrantTarget({
                          sgid: Number(selectedGroup), groupName: selectedGroupName, cldbid: Number(c.cldbid),
                          clientName: c.client_nickname || t('pages.serverGroups.dbidLabel', { id: c.cldbid }),
                        });
                      }}
                    >
                      <Clock className="h-3 w-3 mr-1" /> {t('pages.temporaryGroups.addTemporary')}
                    </Button>
                  </div>
                ))
              ) : dbClientsError && !dbClients ? (
                <LoadError error={dbClientsError} />
              ) : (
                <p className="text-sm text-muted-foreground text-center py-8">{t('pages.serverGroups.noMatchingClients')}</p>
              )}
            </div>
          </ScrollArea>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowAddMember(false)}>{t('common.close')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showCreate} onOpenChange={setShowCreate}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('pages.serverGroups.createServerGroupTitle')}</DialogTitle></DialogHeader>
          <div><Label className="text-xs">{t('pages.serverGroups.groupNameLabel')}</Label><Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={t('pages.serverGroups.newGroupPlaceholder')} autoFocus /></div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCreate(false)}>{t('common.cancel')}</Button>
            <Button onClick={() => { createGroup.mutate(newName, { onSuccess: () => { toast.success(t('pages.serverGroups.groupCreated')); setShowCreate(false); setNewName(''); }, onError: toastError }); }}>{t('common.create')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={() => { setDeleteTarget(null); deleteBackup.reset(); }}
        title={t('pages.serverGroups.deleteServerGroupTitle')}
        description={t('pages.serverGroups.deleteGroupDescription', { name: deleteTarget?.name })}
        confirmLabel={t('common.delete')}
        destructive
        onConfirm={() => void deleteBackup.guard(runDelete)}
        loading={deleteGroup.isPending || deleteBackup.busy}
        confirmDisabled={deleteBackup.canSkip}
      >
        <BackupStep step={deleteBackup} disabled={deleteGroup.isPending} />
      </ConfirmDialog>

      <ConfirmDialog
        open={showBulkDelete}
        onOpenChange={(open) => { setShowBulkDelete(open); deleteBackup.reset(); }}
        title={t('pages.serverGroups.deleteServerGroupsTitle')}
        description={t('pages.serverGroups.bulkDeleteDescription', { count: checkedIds.size })}
        confirmLabel={t('common.delete')}
        destructive
        onConfirm={() => void deleteBackup.guard((skip) => void runBulkDelete(skip))}
        loading={bulkDeleting || deleteBackup.busy}
        confirmDisabled={deleteBackup.canSkip}
      >
        <BackupStep step={deleteBackup} disabled={bulkDeleting} />
      </ConfirmDialog>
    </div>
  );
}
