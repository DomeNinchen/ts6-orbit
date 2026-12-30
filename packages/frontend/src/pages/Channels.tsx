import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { useAddressTarget, revealSearchTarget } from '@/lib/search-target';
import { channelParents } from '@/lib/search';
import { useTranslation } from 'react-i18next';
import { useChannels, useCreateChannel, useDeleteChannel, useEditChannel, useMoveChannel } from '@/hooks/use-channels';
import { useClients } from '@/hooks/use-clients';
import { useServerGroups } from '@/hooks/use-groups';
import { useUserSettings, useSaveUserSetting } from '@/hooks/use-user-settings';
import { CHANNEL_DESCRIPTION_MAX_BYTES, CHANNEL_TOPIC_MAX_BYTES, CHANNEL_TREE_IDLE_MINUTES_DEFAULT, parseSpacerInfo, utf8Length, type WidgetChannelNode } from '@ts6/common';
import { ClientTreeEntry, toTreeClient, toTreeGroups, type TreeClient, type TreeGroup } from '@/components/channels/ClientTreeEntry';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ClientTreeContext, type ClientTreeContextValue, type TreeActionKind } from '@/components/channels/ClientTreeCard';
import { ClientActionDialog, type ClientDialogKind } from '@/components/clients/ClientActionDialog';
import { ClientServerGroupsDialog } from '@/components/clients/ClientServerGroupsDialog';
import { ClientDbDetailDialog } from '@/components/client-database/ClientDbDetailDialog';
import { useChannelGroups } from '@/hooks/use-groups';
import { channelsApi } from '@/api/channels.api';
import { useServerStore } from '@/stores/server.store';
import { useAuthStore } from '@/stores/auth.store';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { TeamSpeakTextField } from '@/components/teamspeak-text/TeamSpeakTextField';
import { Checkbox } from '@/components/ui/checkbox';
import { Switch } from '@/components/ui/switch';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { BackupStep, useBackupStep } from '@/components/shared/BackupStep';
import { useRestoreLink } from '@/components/snapshot/use-restore-link';
import { EditChannelDialog } from '@/components/channels/EditChannelDialog';
import {
  CHANNEL_EXTRA_PERMS, ChannelPermsSection, channelPermFailureText, channelPermsValid, invalidateChannelPermQueries,
  writeChannelPerms, type ChannelPermValues,
} from '@/components/channels/ChannelPermsSection';
import { useQueryClient } from '@tanstack/react-query';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { EmptyState } from '@/components/shared/EmptyState';
import { HeightArea, HeightSelect } from '@/components/shared/AreaHeight';
import { cn } from '@/lib/utils';
import { Hash, Plus, Trash2, Pencil, ChevronRight, ChevronDown, Users, Lock, Volume2, Copy, X, ListChecks } from 'lucide-react';
import { toast } from 'sonner';
import { errorReason } from '@/lib/ts-errors';
import { reportBulk, settledOutcomes } from '@/components/shared/BulkResultDialog';
import { SaveToLibrary } from '@/components/templates/SaveToLibrary';

/** The bulk edit dialog starts with nothing ticked, whatever the last one was used for. */
const BULK_EDIT_START = {
  topic: { apply: false, value: '' },
  description: { apply: false, value: '' },
  maxClients: { apply: false, limited: true, value: '10' },
  codec: { apply: false, value: '4' },
  codecQuality: { apply: false, value: '7' },
  talkPower: { apply: false, value: '0' },
  permanent: { apply: false, value: true },
};

interface ChannelNode {
  cid: number;
  pid: number;
  channel_name: string;
  channel_topic: string;
  total_clients: number;
  channel_flag_permanent: number;
  channel_flag_password: number;
  channel_codec_quality: number;
  children: ChannelNode[];
}

function buildTree(channels: any[]): ChannelNode[] {
  const normalized = channels.map((ch) => ({
    ...ch,
    cid: Number(ch.cid),
    pid: Number(ch.pid),
    total_clients: Number(ch.total_clients) || 0,
    channel_flag_permanent: Number(ch.channel_flag_permanent) || 0,
    channel_flag_password: Number(ch.channel_flag_password) || 0,
    channel_codec_quality: Number(ch.channel_codec_quality) || 0,
    channel_topic: ch.channel_topic || '',
  }));
  const map = new Map<number, ChannelNode>();
  const roots: ChannelNode[] = [];
  normalized.forEach((ch) => map.set(ch.cid, { ...ch, children: [] }));
  normalized.forEach((ch) => {
    const node = map.get(ch.cid)!;
    if (ch.pid === 0) roots.push(node);
    else map.get(ch.pid)?.children.push(node);
  });
  return roots;
}

/** A spacer drawn the way the TeamSpeak client shows it; the row around it keeps every channel action (#600). */
function SpacerLabel({ type, text }: { type: WidgetChannelNode['spacerType']; text: string }) {
  if (type === 'line' || type === 'dashline' || type === 'dotline') {
    return <span aria-hidden className={cn('flex-1 border-t border-muted-foreground', type === 'dashline' && 'border-dashed', type === 'dotline' && 'border-dotted')} />;
  }
  return (
    <span className={cn(
      'flex-1 min-w-0 overflow-hidden whitespace-pre text-xs font-semibold tracking-wide text-muted-foreground',
      type === 'center' && 'text-center', type === 'right' && 'text-right',
    )}>
      {type === 'repeat' && text ? text.repeat(Math.ceil(200 / text.length)) : text}
    </span>
  );
}

interface TreeNodeProps {
  node: ChannelNode;
  depth?: number;
  canEdit: boolean;
  canDelete: boolean;
  clientsByChannel: Map<number, TreeClient[]>;
  idleAfterMs: number;
  onDelete: (cid: number, name: string) => void;
  onEdit: (node: ChannelNode) => void;
  onDuplicate: (node: ChannelNode) => void;
  onDrop: (draggedCid: number, targetCid: number) => void;
  draggedCid: number | null;
  setDraggedCid: (cid: number | null) => void;
  selected: Set<number>;
  onToggleSelect: (cid: number) => void;
  /** Channels to unfold so a target opened from the global search is in view. */
  openCids: Set<number>;
}

function ChannelTreeNode({ node, depth = 0, canEdit, canDelete, clientsByChannel, idleAfterMs, onDelete, onEdit, onDuplicate, onDrop, draggedCid, setDraggedCid, selected, onToggleSelect, openCids }: TreeNodeProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(true);
  useEffect(() => { if (openCids.has(node.cid)) setExpanded(true); }, [openCids, node.cid]);
  const [dropOver, setDropOver] = useState(false);
  const hasChildren = node.children.length > 0;
  const clients = clientsByChannel.get(node.cid) || [];
  const hasContent = hasChildren || clients.length > 0;
  // Same rule as the widgets: only a permanent top-level channel can be a spacer.
  const spacer = parseSpacerInfo(node.channel_name, node.pid === 0 && node.channel_flag_permanent === 1);

  const handleDragStart = (e: React.DragEvent) => {
    e.dataTransfer.setData('text/plain', String(node.cid));
    e.dataTransfer.effectAllowed = 'move';
    setDraggedCid(node.cid);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (draggedCid && draggedCid !== node.cid) {
      setDropOver(true);
    }
  };

  const handleDragLeave = () => setDropOver(false);

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDropOver(false);
    const cidStr = e.dataTransfer.getData('text/plain');
    const cid = Number(cidStr);
    if (cid && cid !== node.cid) {
      onDrop(cid, node.cid);
    }
  };

  const handleDragEnd = () => setDraggedCid(null);

  return (
    <>
      <div
        data-search-target={`channel-${node.cid}`}
        className={cn(
          'col-span-full grid grid-cols-subgrid items-center py-1 px-2 rounded-xs hover:bg-muted/30 transition-colors group text-sm',
          canEdit && 'cursor-grab active:cursor-grabbing',
          dropOver && 'bg-primary/10 ring-1 ring-inset ring-primary-text',
          draggedCid === node.cid && 'opacity-40',
        )}
        style={{ paddingLeft: `calc(var(--indent) * ${depth} + 4px)` }}
        draggable={canEdit}
        onDragStart={canEdit ? handleDragStart : undefined}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onDragEnd={handleDragEnd}
      >
        <div className="flex items-center gap-1 min-w-0">
          {canEdit && (
            <Checkbox
              checked={selected.has(node.cid)}
              onCheckedChange={() => onToggleSelect(node.cid)}
              onClick={(e) => e.stopPropagation()}
              aria-label={t('pages.channels.selectChannel')}
            />
          )}

          {hasContent ? (
            <button onClick={() => setExpanded(!expanded)} className="p-0.5 hover:bg-muted rounded-xs">
              {expanded ? <ChevronDown className="h-3 w-3 text-muted-foreground" /> : <ChevronRight className="h-3 w-3 text-muted-foreground" />}
            </button>
          ) : (
            <span className="w-4" />
          )}

          {spacer.isSpacer ? (
            // The raw name stays reachable as a tooltip, since the spacer look hides its [spacer] part.
            <span className="flex-1 min-w-0 flex items-center" title={node.channel_name}>
              <SpacerLabel type={spacer.spacerType} text={spacer.spacerText} />
            </span>
          ) : (
            <>
              <Hash className="h-3.5 w-3.5 text-primary shrink-0" />
              <span className="truncate flex-1">{node.channel_name}</span>
            </>
          )}
        </div>

        <span className="text-right text-[10px] font-mono-data text-muted-foreground">#{node.cid}</span>

        <div className="flex items-center gap-1.5">
          {node.channel_flag_password === 1 && <Lock className="h-3 w-3 text-amber-700 dark:text-amber-400" />}
          {(node.total_clients > 0 || clients.length > 0) && (
            <span className="ml-auto flex items-center gap-0.5 text-[10px] text-muted-foreground font-mono-data">
              <Users className="h-3 w-3" />
              {clients.length || node.total_clients}
            </span>
          )}
        </div>

        {canEdit && (
          // Hover only hid them from keyboard and touch users: focus and hover-less screens show them too
          <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
            <button
              onClick={() => onDuplicate(node)}
              title={t('pages.channels.useAsTemplate')}
              aria-label={t('pages.channels.useAsTemplate')}
              className="p-1 rounded-xs hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
            >
              <Copy className="h-3 w-3" />
            </button>
            <button
              onClick={() => onEdit(node)}
              title={t('common.edit')}
              aria-label={t('common.edit')}
              className="p-1 rounded-xs hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
            >
              <Pencil className="h-3 w-3" />
            </button>
            {canDelete && (
              <button
                onClick={() => onDelete(node.cid, node.channel_name)}
                title={t('common.delete')}
                aria-label={t('common.delete')}
                className="p-1 rounded-xs hover:bg-destructive/20 text-muted-foreground hover:text-destructive transition-colors"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            )}
          </div>
        )}
      </div>

      {expanded && (
        <>
          {clients.map((client) => (
            <ClientTreeEntry key={client.clid} client={client} depth={depth + 1} idleAfterMs={idleAfterMs} />
          ))}
          {node.children.map((child) => (
            <ChannelTreeNode
              key={child.cid}
              node={child}
              depth={depth + 1}
              canEdit={canEdit}
              canDelete={canDelete}
              clientsByChannel={clientsByChannel}
              idleAfterMs={idleAfterMs}
              onDelete={onDelete}
              onEdit={onEdit}
              onDuplicate={onDuplicate}
              onDrop={onDrop}
              draggedCid={draggedCid}
              setDraggedCid={setDraggedCid}
              selected={selected}
              onToggleSelect={onToggleSelect}
              openCids={openCids}
            />
          ))}
        </>
      )}
    </>
  );
}

export default function Channels() {
  const { t } = useTranslation();
  const { selectedConfigId, selectedSid } = useServerStore();
  const canEdit = useAuthStore((s) => s.can('channels.edit'));
  // The delete route checks channels.delete, not channels.edit
  const canDelete = useAuthStore((s) => s.can('channels.edit') && s.can('channels.delete'));
  const { data: channelData, isLoading: channelsLoading, error: channelsError } = useChannels();
  const { data: clientData, error: clientsError } = useClients();
  // Without groups.view nothing is asked for: the tree just shows no group icons.
  const canViewGroups = useAuthStore((s) => s.can('groups.view'));
  const { data: groupData } = useServerGroups(canViewGroups);
  const groups = useMemo(() => (canViewGroups ? toTreeGroups(groupData) : new Map<number, TreeGroup>()), [canViewGroups, groupData]);
  const { data: userSettings, isFetched: settingsFetched } = useUserSettings();
  const saveIdleMinutes = useSaveUserSetting('channelTreeIdleMinutes');
  const idleMinutes = userSettings?.channelTreeIdleMinutes ?? CHANNEL_TREE_IDLE_MINUTES_DEFAULT;
  // One set of action dialogs for the whole tree; a row's card or right-click menu picks what opens.
  const [clientAction, setClientAction] = useState<{ kind: Exclude<TreeActionKind, 'info' | 'file'>; client: TreeClient } | null>(null);
  const navigate = useNavigate();
  const treeContext = useMemo<ClientTreeContextValue>(() => ({
    groups,
    channelName: (cid) => (Array.isArray(channelData) ? channelData : []).find((ch: any) => Number(ch.cid) === cid)?.channel_name ?? `#${cid}`,
    run: (kind, client) => { if (kind === 'file') navigate(`/moderation?uid=${encodeURIComponent(client.uid)}`); else setClientAction({ kind, client }); },
  }), [groups, channelData, navigate]);
  const createChannel = useCreateChannel();
  const deleteChannel = useDeleteChannel();
  const editChannel = useEditChannel();
  const moveChannel = useMoveChannel();

  const [showCreate, setShowCreate] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ cid: number; name: string } | null>(null);
  const [showBulkDelete, setShowBulkDelete] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const deleteBackup = useBackupStep('channels', 1, !!deleteTarget || showBulkDelete);
  const restoreLink = useRestoreLink();
  const [editTarget, setEditTarget] = useState<Pick<ChannelNode, 'cid' | 'channel_name'> | null>(null);
  const [newNames, setNewNames] = useState('');
  // The create dialog's extra channel permissions (#526), applied to every new channel
  const canPerms = useAuthStore((s) => s.can('permissions.edit'));
  const [newPerms, setNewPerms] = useState<ChannelPermValues>({});
  const [createPending, setCreatePending] = useState(false);
  const qc = useQueryClient();
  const [draggedCid, setDraggedCid] = useState<number | null>(null);

  const [selected, setSelected] = useState<Set<number>>(new Set());
  const toggleSelect = (cid: number) => setSelected((prev) => {
    const next = new Set(prev);
    next.has(cid) ? next.delete(cid) : next.add(cid);
    return next;
  });

  const [showBulkEdit, setShowBulkEdit] = useState(false);
  const [bulkEdit, setBulkEdit] = useState(BULK_EDIT_START);
  const topicBytes = utf8Length(bulkEdit.topic.value);
  const topicTooLong = bulkEdit.topic.apply && topicBytes > CHANNEL_TOPIC_MAX_BYTES;
  const descriptionTooLong = bulkEdit.description.apply && utf8Length(bulkEdit.description.value) > CHANNEL_DESCRIPTION_MAX_BYTES;
  const maxClientsInvalid = bulkEdit.maxClients.apply && bulkEdit.maxClients.limited && !/^\d{1,9}$/.test(bulkEdit.maxClients.value);
  const [bulkEditPending, setBulkEditPending] = useState(false);
  // Extra channel permissions for the selected channels (#526): filled fields are written to each
  const [bulkPerms, setBulkPerms] = useState<ChannelPermValues>({});

  const [duplicateSource, setDuplicateSource] = useState<ChannelNode | null>(null);
  const [duplicateName, setDuplicateName] = useState('');
  const [duplicatePending, setDuplicatePending] = useState(false);

  const tree = useMemo(() => {
    if (!channelData || !Array.isArray(channelData)) return [];
    return buildTree(channelData);
  }, [channelData]);

  // ?cid= from the global search: unfold the channel's parents, then scroll to it. The user's settings
  // come first: they set the tree's height, and a later change would move the channel out of view.
  const [openCids, setOpenCids] = useState<Set<number>>(new Set());
  useAddressTarget('cid', settingsFetched && Array.isArray(channelData), (value) => {
    const parents = channelParents(channelData as any[], Number(value));
    if (!parents) return;
    setOpenCids(parents);
    revealSearchTarget(`channel-${value}`);
  });

  const clientsByChannel = useMemo(() => {
    const map = new Map<number, TreeClient[]>();
    if (!clientData || !Array.isArray(clientData)) return map;
    for (const c of clientData) {
      const entry = toTreeClient(c);
      const cid = entry.cid;
      if (!map.has(cid)) map.set(cid, []);
      map.get(cid)!.push(entry);
    }
    return map;
  }, [clientData]);

  if (!selectedConfigId || !selectedSid) return <EmptyState icon={Hash} title={t('pages.noServerSelected')} />;
  if (channelsLoading) return <PageLoader />;
  if (channelsError && !channelData) return <LoadError error={channelsError} />;

  const errorText = (err: unknown) => errorReason(err, t);

  const handleCreate = async () => {
    const names = newNames.split('\n').map((n) => n.trim()).filter(Boolean);
    if (names.length === 0 || !channelPermsValid(newPerms)) return;
    const withPerms = canPerms && CHANNEL_EXTRA_PERMS.some((p) => newPerms[p]?.trim());
    setCreatePending(true);
    const results = await Promise.allSettled(
      names.map((channel_name) => createChannel.mutateAsync({ channel_name, channel_flag_permanent: 1 })),
    );
    // A new channel has no id yet: its line number keeps the rows apart.
    const outcomes = settledOutcomes(names.map((name, i) => ({ id: i + 1, name })), results, errorText);
    if (withPerms) {
      // channelcreate has answered a bare ok without cid (seen up to beta14): find the new
      // top-level channel by its name then, which was free or the create would have failed.
      const cidOf = (v: any) => Number((Array.isArray(v) ? v[0] : v)?.cid) || 0;
      const needLookup = results.some((r) => r.status === 'fulfilled' && !cidOf(r.value));
      const list: any[] = needLookup ? await channelsApi.list(selectedConfigId, selectedSid).catch(() => []) : [];
      await Promise.all(outcomes.map(async (o, i) => {
        const r = results[i];
        if (r.status !== 'fulfilled') return;
        const cid = cidOf(r.value)
          || Number(list.find((ch) => ch.channel_name === o.name && Number(ch.pid) === 0)?.cid);
        // A refused permission does not undo the channel, it is only reported
        const failed = cid
          ? await writeChannelPerms(selectedConfigId, selectedSid, cid, newPerms, {}, t)
          : [{ permsid: '-', reason: t('components.channelPerms.cidUnknown') }];
        if (failed.length > 0) {
          outcomes[i] = { ...o, status: 'failed', message: t('components.channelPerms.createdButFailed', { list: channelPermFailureText(failed) }) };
        }
      }));
      invalidateChannelPermQueries(qc, selectedConfigId, selectedSid);
    }
    setCreatePending(false);
    reportBulk(t('pages.channels.createChannel'), t('pages.channels.channelsCreated', { count: names.length }), outcomes);
    setShowCreate(false);
    setNewNames('');
    setNewPerms({});
  };

  const handleBulkEditSave = async () => {
    const data: any = {};
    if (bulkEdit.topic.apply) data.channel_topic = bulkEdit.topic.value;
    if (bulkEdit.description.apply) data.channel_description = bulkEdit.description.value;
    if (bulkEdit.maxClients.apply) {
      // TeamSpeak ignores the number as long as the channel is flagged as unlimited.
      data.channel_flag_maxclients_unlimited = bulkEdit.maxClients.limited ? 0 : 1;
      if (bulkEdit.maxClients.limited) data.channel_maxclients = Number(bulkEdit.maxClients.value);
    }
    if (bulkEdit.codec.apply) data.channel_codec = Number(bulkEdit.codec.value);
    if (bulkEdit.codecQuality.apply) data.channel_codec_quality = Number(bulkEdit.codecQuality.value);
    if (bulkEdit.talkPower.apply) data.channel_needed_talk_power = Number(bulkEdit.talkPower.value);
    if (bulkEdit.permanent.apply) data.channel_flag_permanent = bulkEdit.permanent.value ? 1 : 0;
    const withPerms = canPerms && CHANNEL_EXTRA_PERMS.some((p) => bulkPerms[p]?.trim());
    if (!channelPermsValid(bulkPerms)) return;
    if (Object.keys(data).length === 0 && !withPerms) { setShowBulkEdit(false); return; }

    setBulkEditPending(true);
    const targets = Array.from(selected).map((cid) => ({ id: cid, name: (Array.isArray(channelData) ? channelData : []).find((ch: any) => Number(ch.cid) === cid)?.channel_name ?? `#${cid}` }));
    const results = Object.keys(data).length > 0
      ? await Promise.allSettled(targets.map(({ id }) => editChannel.mutateAsync({ cid: id, data })))
      : targets.map(() => ({ status: 'fulfilled', value: undefined }) as PromiseSettledResult<unknown>);
    const outcomes = settledOutcomes(targets, results, errorText);
    if (withPerms) {
      // Only filled fields are written (original = {}): with several channels nothing is removed
      await Promise.all(outcomes.map(async (o, i) => {
        if (results[i].status !== 'fulfilled') return;
        const failed = await writeChannelPerms(selectedConfigId, selectedSid, targets[i].id, bulkPerms, {}, t);
        if (failed.length > 0) outcomes[i] = { ...o, status: 'failed', message: t('components.channelPerms.saveFailed', { list: channelPermFailureText(failed) }) };
      }));
      invalidateChannelPermQueries(qc, selectedConfigId, selectedSid);
    }
    setBulkEditPending(false);
    reportBulk(t('pages.channels.editCountTitle', { count: selected.size }), t('pages.channels.bulkUpdatedCount', { count: selected.size }), outcomes);
    setShowBulkEdit(false);
    setBulkPerms({});
    setSelected(new Set());
  };

  // A selected sub-channel goes with its selected parent (channeldelete force=1), so only the
  // topmost selected channels are deleted; deleting the child as well would fail as "invalid ID".
  // The template library saves a channel with everything below it, so there too only the topmost count.
  const topmostSelected = () => {
    const list: any[] = Array.isArray(channelData) ? channelData : [];
    const parentOf = new Map(list.map((ch) => [Number(ch.cid), Number(ch.pid)]));
    const covered = (cid: number) => {
      for (let p = parentOf.get(cid) ?? 0; p; p = parentOf.get(p) ?? 0) if (selected.has(p)) return true;
      return false;
    };
    return Array.from(selected).filter((cid) => !covered(cid)).map((cid) => ({
      id: cid, name: list.find((ch) => Number(ch.cid) === cid)?.channel_name ?? `#${cid}`,
    }));
  };

  const runBulkDelete = async (skipBackup: boolean) => {
    setBulkDeleting(true);
    const targets = topmostSelected();
    const results = await Promise.allSettled(targets.map((ch) => deleteChannel.mutateAsync({ cid: ch.id, skipBackup })));
    setBulkDeleting(false);
    setShowBulkDelete(false);
    reportBulk(t('pages.channels.deleteSelected'), t('pages.channels.bulkDeleteSuccess', { count: targets.length }),
      settledOutcomes(targets, results, errorText),
      restoreLink(results.map((r) => (r.status === 'fulfilled' ? r.value : undefined)), targets.map((ch) => `channel:${ch.id}`)));
    setSelected(new Set());
  };

  const handleDuplicate = async () => {
    if (!duplicateSource || !duplicateName.trim() || !selectedConfigId || !selectedSid) return;
    setDuplicatePending(true);
    try {
      const info = await channelsApi.get(selectedConfigId, selectedSid, duplicateSource.cid);
      const source = Array.isArray(info) ? info[0] : info;
      const data: any = {
        channel_name: duplicateName.trim(),
        channel_topic: source?.channel_topic,
        channel_description: source?.channel_description,
        channel_codec: source?.channel_codec,
        channel_codec_quality: source?.channel_codec_quality,
        channel_maxclients: source?.channel_maxclients,
        channel_maxfamilyclients: source?.channel_maxfamilyclients,
        channel_flag_permanent: source?.channel_flag_permanent,
        channel_flag_semi_permanent: source?.channel_flag_semi_permanent,
        channel_needed_talk_power: source?.channel_needed_talk_power,
        cpid: source?.pid,
      };
      await createChannel.mutateAsync(data);
      toast.success(t('pages.channels.duplicateCreated', { newName: duplicateName.trim(), sourceName: duplicateSource.channel_name }));
      setDuplicateSource(null);
      setDuplicateName('');
    } catch (err: any) {
      toast.error(t('pages.channels.duplicateFailed'), { description: errorReason(err, t) });
    } finally {
      setDuplicatePending(false);
    }
  };

  const runDelete = (skipBackup: boolean) => {
    if (!deleteTarget) return;
    deleteChannel.mutate({ cid: deleteTarget.cid, skipBackup }, {
      onSuccess: (res) => {
        toast.success(t('pages.channels.channelDeleted'), restoreLink([res], [`channel:${deleteTarget.cid}`]));
        setDeleteTarget(null);
      },
      onError: (err) => { if (!deleteBackup.caught(err, runDelete)) toast.error(t('pages.channels.channelDeleteFailed'), { description: errorReason(err, t) }); },
    });
  };
  const handleDelete = () => void deleteBackup.guard(runDelete);

  const handleEditOpen = (node: ChannelNode) => setEditTarget(node);

  // A single ticked channel gets the full dialog with its current values, the bulk one starts empty (#598)
  const handleEditSelected = () => {
    if (selected.size !== 1) { setBulkEdit(BULK_EDIT_START); setBulkPerms({}); setShowBulkEdit(true); return; }
    const [cid] = selected;
    const channel = (Array.isArray(channelData) ? channelData : []).find((ch: any) => Number(ch.cid) === cid);
    setEditTarget({ cid, channel_name: channel?.channel_name ?? `#${cid}` });
  };

  const handleDrop = (draggedCid: number, targetCid: number) => {
    moveChannel.mutate({ cid: draggedCid, data: { cpid: targetCid } }, {
      onSuccess: () => toast.success(t('pages.channels.channelMoved')),
      onError: (err) => toast.error(t('pages.channels.channelMoveFailed'), { description: errorReason(err, t) }),
    });
  };

  const totalClients = clientsByChannel.size > 0
    ? Array.from(clientsByChannel.values()).reduce((sum, arr) => sum + arr.length, 0)
    : 0;

  return (
    <ClientTreeContext.Provider value={treeContext}>
    <TooltipProvider delayDuration={300}>
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">{t('nav.items.channels')}</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            {t('pages.channels.channelCount', { count: Array.isArray(channelData) ? channelData.length : 0 })} · {t('pages.channels.clientsOnlineCount', { count: totalClients })}
          </p>
        </div>
        {canEdit && (
          <Button size="sm" onClick={() => setShowCreate(true)}>
            <Plus className="h-4 w-4 mr-1" /> {t('pages.channels.createChannel')}
          </Button>
        )}
      </div>

      {clientsError && !clientData && <LoadError error={clientsError} />}

      {canEdit && selected.size > 0 && (
        <div className="card-hero flex flex-wrap items-center gap-3 rounded-md border border-primary/30 bg-primary/5 px-4 py-2.5">
          <span className="text-sm font-medium">{t('pages.channels.selectedCount', { count: selected.size })}</span>
          <div className="flex-1" />
          <Button size="sm" variant="outline" onClick={handleEditSelected}>
            <ListChecks className="h-3.5 w-3.5 mr-1.5" /> {t('pages.channels.editSelected')}
          </Button>
          <SaveToLibrary kind="channel" targets={topmostSelected} onSaved={() => setSelected(new Set())} />
          {canDelete && (
            <Button size="sm" variant="outline" className="text-destructive hover:text-destructive" onClick={() => setShowBulkDelete(true)}>
              <Trash2 className="h-3.5 w-3.5 mr-1.5" /> {t('pages.channels.deleteSelected')}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
            <X className="h-3.5 w-3.5 mr-1.5" /> {t('common.clear')}
          </Button>
        </div>
      )}

      <Card className="card-hero">
        <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
            <Volume2 className="h-4 w-4 text-primary" />
            {t('pages.channels.channelTree')}
          </CardTitle>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <HeightSelect settingKey="channelTreeHeight" />
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              {t('pages.channels.idleAfter')}
              <Select value={String(idleMinutes)} onValueChange={(v) => saveIdleMinutes.mutate(Number(v), { onError: (err) => toast.error(t('pages.channels.idleAfterSaveFailed'), { description: errorReason(err, t) }) })}>
                <SelectTrigger className="h-7 w-[90px] text-xs" aria-label={t('pages.channels.idleAfter')}><SelectValue /></SelectTrigger>
                <SelectContent>
                  {[...new Set([1, 2, 5, 10, 15, 30, 60, idleMinutes])].sort((a, b) => a - b).map((m) => (
                    <SelectItem key={m} value={String(m)}>{t('pages.channels.minutes', { count: m })}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>
        </div>
        </CardHeader>
        <CardContent>
          <HeightArea settingKey="channelTreeHeight">
            {/* Columns of every row: name, channel number, lock and user count, buttons. As wide as their widest cell, so they line up. */}
            <div className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto] gap-x-1 [--indent:8px] sm:gap-x-2 sm:[--indent:16px]">
              {tree.map((node) => (
                <ChannelTreeNode
                  key={node.cid}
                  node={node}
                  canEdit={canEdit}
                  canDelete={canDelete}
                  clientsByChannel={clientsByChannel}
                  idleAfterMs={idleMinutes * 60_000}
                  onDelete={(cid, name) => setDeleteTarget({ cid, name })}
                  onEdit={handleEditOpen}
                  onDuplicate={(node) => { setDuplicateSource(node); setDuplicateName(''); }}
                  onDrop={handleDrop}
                  draggedCid={draggedCid}
                  setDraggedCid={setDraggedCid}
                  selected={selected}
                  onToggleSelect={toggleSelect}
                  openCids={openCids}
                />
              ))}
            </div>
          </HeightArea>
        </CardContent>
      </Card>

      {/* Create Dialog */}
      <Dialog open={showCreate} onOpenChange={setShowCreate}>
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t('pages.channels.createChannel')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label className="text-xs">{t('pages.channels.channelNamesLabel')}</Label>
              <Textarea
                value={newNames}
                onChange={(e) => setNewNames(e.target.value)}
                placeholder={t('pages.channels.channelNamesPlaceholder')}
                rows={3}
                autoFocus
              />
            </div>
            {canPerms && <ChannelPermsSection values={newPerms} onChange={setNewPerms} disabled={createPending} />}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCreate(false)}>{t('common.cancel')}</Button>
            <Button onClick={handleCreate} disabled={!newNames.trim() || createPending || !channelPermsValid(newPerms)}>{t('common.create')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk Edit Dialog */}
      <Dialog open={showBulkEdit} onOpenChange={(v) => !v && setShowBulkEdit(false)}>
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t('pages.channels.editCountTitle', { count: selected.size })}</DialogTitle>
          </DialogHeader>
          <p className="text-[11px] text-muted-foreground">{t('pages.channels.bulkEditHint')}</p>
          <div className="space-y-3">
            <div className="flex items-start gap-2">
              <Checkbox className="mt-2" aria-label={t('components.editChannelDialog.topic')} checked={bulkEdit.topic.apply} onCheckedChange={(v) => setBulkEdit({ ...bulkEdit, topic: { ...bulkEdit.topic, apply: !!v } })} />
              <Label className="text-xs w-28 mt-2.5">{t('components.editChannelDialog.topic')}</Label>
              <div className="flex-1 min-w-0">
                <Input className="h-8 text-xs" placeholder={t('pages.channels.emptyClears')} disabled={!bulkEdit.topic.apply} aria-label={t('components.editChannelDialog.topic')}
                  value={bulkEdit.topic.value} onChange={(e) => setBulkEdit({ ...bulkEdit, topic: { ...bulkEdit.topic, value: e.target.value } })} />
                {topicTooLong && <p className="text-[11px] text-destructive mt-1">{t('common.tooLongBytes', { bytes: topicBytes, max: CHANNEL_TOPIC_MAX_BYTES })}</p>}
              </div>
            </div>
            <div className="flex items-start gap-2">
              <Checkbox className="mt-2" aria-label={t('common.description')} checked={bulkEdit.description.apply} onCheckedChange={(v) => setBulkEdit({ ...bulkEdit, description: { ...bulkEdit.description, apply: !!v } })} />
              <Label className="text-xs w-28 mt-2.5">{t('common.description')}</Label>
              <div className="flex-1 min-w-0">
                <TeamSpeakTextField label={t('common.description')} value={bulkEdit.description.value} onChange={(value) => setBulkEdit({ ...bulkEdit, description: { ...bulkEdit.description, value } })}
                  maxBytes={CHANNEL_DESCRIPTION_MAX_BYTES} rows={3} placeholder={t('pages.channels.emptyClears')} disabled={!bulkEdit.description.apply} />
              </div>
            </div>
            <div className="flex items-start gap-2">
              <Checkbox className="mt-2" aria-label={t('components.editChannelDialog.maxClients')} checked={bulkEdit.maxClients.apply} onCheckedChange={(v) => setBulkEdit({ ...bulkEdit, maxClients: { ...bulkEdit.maxClients, apply: !!v } })} />
              <Label className="text-xs w-28 mt-2.5">{t('components.editChannelDialog.maxClients')}</Label>
              <div className="flex-1 min-w-0">
                <div className="flex gap-2">
                  <Select value={bulkEdit.maxClients.limited ? 'limited' : 'unlimited'} onValueChange={(v) => setBulkEdit({ ...bulkEdit, maxClients: { ...bulkEdit.maxClients, limited: v === 'limited' } })} disabled={!bulkEdit.maxClients.apply}>
                    <SelectTrigger className="h-8 text-xs flex-1" aria-label={t('components.editChannelDialog.maxClients')}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="limited">{t('components.editChannelDialog.limited')}</SelectItem>
                      <SelectItem value="unlimited">{t('components.editChannelDialog.unlimited')}</SelectItem>
                    </SelectContent>
                  </Select>
                  {bulkEdit.maxClients.limited && (
                    <Input type="number" min={0} className="h-8 text-xs flex-1" disabled={!bulkEdit.maxClients.apply} aria-label={t('components.editChannelDialog.maxClients')}
                      value={bulkEdit.maxClients.value} onChange={(e) => setBulkEdit({ ...bulkEdit, maxClients: { ...bulkEdit.maxClients, value: e.target.value } })} />
                  )}
                </div>
                {maxClientsInvalid && <p className="text-[11px] text-destructive mt-1">{t('pages.channels.invalidMaxClients')}</p>}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Checkbox checked={bulkEdit.codec.apply} onCheckedChange={(v) => setBulkEdit({ ...bulkEdit, codec: { ...bulkEdit.codec, apply: !!v } })} />
              <Label className="text-xs w-28">{t('pages.channels.codec')}</Label>
              <Select value={bulkEdit.codec.value} onValueChange={(v) => setBulkEdit({ ...bulkEdit, codec: { ...bulkEdit.codec, value: v } })} disabled={!bulkEdit.codec.apply}>
                <SelectTrigger className="h-8 text-xs flex-1"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="4">{t('pages.channels.opusVoice')}</SelectItem>
                  <SelectItem value="5">{t('pages.channels.opusMusic')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-center gap-2">
              <Checkbox checked={bulkEdit.codecQuality.apply} onCheckedChange={(v) => setBulkEdit({ ...bulkEdit, codecQuality: { ...bulkEdit.codecQuality, apply: !!v } })} />
              <Label className="text-xs w-28">{t('pages.channels.codecQuality')}</Label>
              <Input type="number" min={0} max={10} className="h-8 text-xs flex-1" disabled={!bulkEdit.codecQuality.apply}
                value={bulkEdit.codecQuality.value} onChange={(e) => setBulkEdit({ ...bulkEdit, codecQuality: { ...bulkEdit.codecQuality, value: e.target.value } })} />
            </div>
            <div className="flex items-center gap-2">
              <Checkbox checked={bulkEdit.talkPower.apply} onCheckedChange={(v) => setBulkEdit({ ...bulkEdit, talkPower: { ...bulkEdit.talkPower, apply: !!v } })} />
              <Label className="text-xs w-28">{t('pages.channels.neededTalkPower')}</Label>
              <Input type="number" min={0} className="h-8 text-xs flex-1" disabled={!bulkEdit.talkPower.apply}
                value={bulkEdit.talkPower.value} onChange={(e) => setBulkEdit({ ...bulkEdit, talkPower: { ...bulkEdit.talkPower, value: e.target.value } })} />
            </div>
            <div className="flex items-center gap-2">
              <Checkbox checked={bulkEdit.permanent.apply} onCheckedChange={(v) => setBulkEdit({ ...bulkEdit, permanent: { ...bulkEdit.permanent, apply: !!v } })} />
              <Label className="text-xs w-28">{t('pages.channels.permanent')}</Label>
              <Switch checked={bulkEdit.permanent.value} onCheckedChange={(v) => setBulkEdit({ ...bulkEdit, permanent: { ...bulkEdit.permanent, value: v } })} disabled={!bulkEdit.permanent.apply} />
            </div>
            {bulkEdit.permanent.apply && !bulkEdit.permanent.value && <p className="text-xs text-destructive" role="alert">{t('pages.channels.notPermanentWarning')}</p>}
            {canPerms && (
              <ChannelPermsSection values={bulkPerms} onChange={setBulkPerms} disabled={bulkEditPending}
                hint={t('components.channelPerms.bulkHint')} />
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowBulkEdit(false)}>{t('common.cancel')}</Button>
            <Button
              onClick={handleBulkEditSave}
              disabled={bulkEditPending || !channelPermsValid(bulkPerms) || topicTooLong || descriptionTooLong || maxClientsInvalid || !(Object.values(bulkEdit).some((f) => f.apply)
                || (canPerms && CHANNEL_EXTRA_PERMS.some((p) => bulkPerms[p]?.trim())))}
            >
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Duplicate (use as template) Dialog */}
      <Dialog open={!!duplicateSource} onOpenChange={(v) => !v && setDuplicateSource(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('pages.channels.duplicateTitle', { name: duplicateSource?.channel_name })}</DialogTitle>
          </DialogHeader>
          <p className="text-[11px] text-muted-foreground">{t('pages.channels.duplicateHint')}</p>
          <div>
            <Label className="text-xs">{t('pages.channels.newChannelNameLabel')}</Label>
            <Input value={duplicateName} onChange={(e) => setDuplicateName(e.target.value)} placeholder={t('pages.channels.duplicateNamePlaceholder', { name: duplicateSource?.channel_name || '' })} autoFocus />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDuplicateSource(null)}>{t('common.cancel')}</Button>
            <Button onClick={handleDuplicate} disabled={!duplicateName.trim() || duplicatePending}>
              <Copy className="h-4 w-4 mr-1" /> {t('pages.channels.duplicate')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit Dialog */}
      <EditChannelDialog
        cid={editTarget?.cid ?? null}
        fallbackName={editTarget?.channel_name ?? ''}
        onClose={() => setEditTarget(null)}
      />

      {/* Delete Confirm */}
      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={() => { setDeleteTarget(null); deleteBackup.reset(); }}
        title={t('pages.channels.deleteChannelTitle')}
        description={t('pages.channels.deleteChannelDescription', { name: deleteTarget?.name })}
        confirmLabel={t('common.delete')}
        destructive
        onConfirm={handleDelete}
        loading={deleteChannel.isPending || deleteBackup.busy}
        confirmDisabled={deleteBackup.canSkip}
      >
        <BackupStep step={deleteBackup} disabled={deleteChannel.isPending} />
      </ConfirmDialog>
      <ConfirmDialog
        open={showBulkDelete}
        onOpenChange={(open) => { setShowBulkDelete(open); deleteBackup.reset(); }}
        title={t('pages.channels.deleteSelected')}
        description={t('pages.channels.bulkDeleteDescription', { count: showBulkDelete ? topmostSelected().length : 0 })}
        confirmLabel={t('common.delete')}
        destructive
        onConfirm={() => void deleteBackup.guard((skip) => void runBulkDelete(skip))}
        loading={bulkDeleting || deleteBackup.busy}
        confirmDisabled={deleteBackup.canSkip}
      >
        {showBulkDelete && (
          <ul className="max-h-40 overflow-y-auto rounded-md border border-border px-3 py-2 text-sm">
            {topmostSelected().map((ch) => <li key={ch.id} className="truncate">{ch.name} <span className="font-mono-data text-[10px] text-muted-foreground">#{ch.id}</span></li>)}
          </ul>
        )}
        <BackupStep step={deleteBackup} disabled={bulkDeleting} />
      </ConfirmDialog>
      <ClientActionDialog
        kind={clientAction && clientAction.kind !== 'groups' && clientAction.kind !== 'profile' ? clientAction.kind as ClientDialogKind : null}
        targets={clientAction ? [{ clid: clientAction.client.clid, name: clientAction.client.nickname }] : []}
        channels={Array.isArray(channelData) ? channelData : []}
        onClose={() => setClientAction(null)}
      />
      <ClientServerGroupsDialog
        target={clientAction?.kind === 'groups' ? { cldbid: clientAction.client.cldbid, name: clientAction.client.nickname, servergroups: clientAction.client.servergroups } : null}
        onClose={() => setClientAction(null)}
      />
      {clientAction?.kind === 'profile' && (
        <TreeProfileDialog cldbid={clientAction.client.cldbid} channels={Array.isArray(channelData) ? channelData : []} onClose={() => setClientAction(null)} />
      )}
    </div>
    </TooltipProvider>
    </ClientTreeContext.Provider>
  );
}

/** The client database's own profile dialog; its ban list and channel groups are read only while it is open. */
function TreeProfileDialog({ cldbid, channels, onClose }: { cldbid: number; channels: any[]; onClose: () => void }) {
  const { data: channelGroups } = useChannelGroups();
  return (
    <ClientDbDetailDialog cldbid={cldbid} channels={channels} channelGroups={Array.isArray(channelGroups) ? channelGroups : []} onClose={onClose} />
  );
}
