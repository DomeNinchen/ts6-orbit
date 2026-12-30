import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { useAddressTarget } from '@/lib/search-target';
import { useClients, useKickClient, useBanClient } from '@/hooks/use-clients';
import { useChannels } from '@/hooks/use-channels';
import { useServerStore } from '@/stores/server.store';
import { useAuthStore } from '@/stores/auth.store';
import { DataTable, type DataTableFeatures } from '@/components/shared/DataTable';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { EmptyState } from '@/components/shared/EmptyState';
import { formatUptime } from '@/lib/utils';
import { errorReason } from '@/lib/ts-errors';
import { clientStatus } from '@/lib/client-status';
import { BulkUndoList } from '@/components/clients/BulkUndoList';
import { ClientAvatar } from '@/components/clients/ClientAvatar';
import { DeleteAvatarDialog, type AvatarOwner } from '@/components/clients/DeleteAvatarDialog';
import { useAvatars } from '@/hooks/use-avatars';
import { ClientActionDialog, type ClientDialogKind, type ClientTarget } from '@/components/clients/ClientActionDialog';
import { Users, MoreHorizontal, LogOut, Ban, Zap, ArrowRightLeft, FolderOpen, ImageOff, Pencil, X } from 'lucide-react';
import { type ColumnDef } from '@tanstack/react-table';
import { toast } from 'sonner';

export default function Clients() {
  const { t } = useTranslation();
  const { selectedConfigId, selectedSid } = useServerStore();
  const canMessage = useAuthStore((s) => s.can('clients.message'));
  const canMove = useAuthStore((s) => s.can('clients.move'));
  const canKick = useAuthStore((s) => s.can('clients.kick'));
  const canBan = useAuthStore((s) => s.can('clients.ban'));
  const canDescribe = useAuthStore((s) => s.can('clients.manage'));
  const canSeeFile = useAuthStore((s) => s.can('moderation.view'));
  const canAvatars = useAuthStore((s) => s.can('clients.avatars'));
  const avatars = useAvatars();
  const [avatarOwner, setAvatarOwner] = useState<AvatarOwner | null>(null);
  const canAct = canMessage || canKick || canBan || canSeeFile || canAvatars;
  const canBulk = canMove || canKick || canBan || canDescribe;
  const { data, isLoading, error } = useClients();
  // ?q= from the global search fills the table's search field.
  const [search, setSearch] = useState<string>();
  useAddressTarget('q', !!selectedSid, setSearch);
  const { data: channelData, error: channelsError } = useChannels();
  // mutate keeps its identity; the hook result is new on every render and would rebuild every row (and its avatar) with it
  const { mutate: kick } = useKickClient();
  const { mutate: ban } = useBanClient();
  const [selected, setSelected] = useState<any[]>([]);
  // Clears the ticks in the table, which then reports the empty selection.
  const [selectionResetKey, setSelectionResetKey] = useState(0);
  const clearSelection = () => setSelectionResetKey((k) => k + 1);
  // The open dialog and whom it acts on: one client from a row's menu, or the selection.
  const [dialog, setDialog] = useState<{ kind: ClientDialogKind; targets: ClientTarget[] } | null>(null);
  const openBulk = (kind: ClientDialogKind) =>
    setDialog({ kind, targets: selected.map((c) => ({ clid: Number(c.clid), name: String(c.client_nickname) })) });

  const channels = Array.isArray(channelData) ? channelData : [];
  // Translates a refusal for a protected target (and known TeamSpeak errors) into the user's language.

  const clients = useMemo(() => {
    if (!data || !Array.isArray(data)) return [];
    return data.filter((c: any) => String(c.client_type) === '0');
  }, [data]);

  const columns: ColumnDef<DataTableFeatures, any>[] = useMemo(() => {
    const cols: ColumnDef<DataTableFeatures, any>[] = [
      {
        accessorKey: 'client_nickname',
        header: t('pages.clients.nickname'),
        cell: ({ row }) => (
          <div className="flex items-center gap-2">
            <ClientAvatar uid={row.original.client_unique_identifier} name={row.original.client_nickname ?? ''} />
            <span className="font-medium">{row.original.client_nickname}</span>
          </div>
        ),
      },
      {
        accessorKey: 'client_country',
        header: t('pages.clients.country'),
        cell: ({ getValue }) => <span className="font-mono-data text-xs">{(getValue() as string) || '-'}</span>,
      },
      {
        accessorKey: 'client_idle_time',
        header: t('pages.clients.idle'),
        cell: ({ getValue }) => <span className="font-mono-data text-xs text-muted-foreground">{formatUptime(Math.floor((getValue() as number) / 1000))}</span>,
      },
      {
        accessorKey: 'client_away',
        header: t('common.status'),
        cell: ({ row }) => {
          const status = clientStatus(row.original);
          if (status === 'away') return <Badge variant="warning" className="text-[10px]">{t('pages.clients.away')}</Badge>;
          if (status === 'muted') return <Badge variant="secondary" className="text-[10px]">{t('pages.clients.muted')}</Badge>;
          return <Badge variant="success" className="text-[10px]">{t('common.active')}</Badge>;
        },
      },
    ];
    if (canAct) {
      cols.push({
        id: 'actions',
        header: '',
        cell: ({ row }) => {
          const c = row.original;
          return (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="h-7 w-7">
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {canMessage && (
                  <DropdownMenuItem onClick={() => setDialog({ kind: 'poke', targets: [{ clid: Number(c.clid), name: String(c.client_nickname) }] })}>
                    <Zap className="mr-2 h-4 w-4" /> {t('pages.clients.poke')}
                  </DropdownMenuItem>
                )}
                {canSeeFile && c.client_unique_identifier && (
                  <DropdownMenuItem asChild>
                    <Link to={`/moderation?uid=${encodeURIComponent(c.client_unique_identifier)}`}><FolderOpen className="mr-2 h-4 w-4" /> {t('pages.moderation.file')}</Link>
                  </DropdownMenuItem>
                )}
                {canAvatars && avatars?.[c.client_unique_identifier] && (
                  <DropdownMenuItem onClick={() => setAvatarOwner({ cldbid: Number(c.client_database_id), uid: c.client_unique_identifier, name: String(c.client_nickname) })}>
                    <ImageOff className="mr-2 h-4 w-4" /> {t('components.clientAvatar.delete')}
                  </DropdownMenuItem>
                )}
                {canKick && (
                  <DropdownMenuItem onClick={() => kick({ clid: c.clid, reasonid: 5, reasonmsg: 'Kicked by admin' }, {
                    onSuccess: () => toast.success(t('pages.clients.kickedName', { name: c.client_nickname })),
                    onError: (err: any) => toast.error(t('pages.clients.kickFailed'), { description: errorReason(err, t) }),
                  })}>
                    <LogOut className="mr-2 h-4 w-4" /> {t('pages.clients.kickFromServer')}
                  </DropdownMenuItem>
                )}
                {canBan && (
                  <DropdownMenuItem className="text-destructive focus:text-destructive" onClick={() => ban({ clid: c.clid, time: 3600, banreason: 'Banned by admin' }, {
                    onSuccess: () => toast.success(t('pages.clients.bannedName', { name: c.client_nickname })),
                    onError: (err: any) => toast.error(t('pages.clients.banFailed'), { description: errorReason(err, t) }),
                  })}>
                    <Ban className="mr-2 h-4 w-4" /> {t('pages.clients.banOneHour')}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          );
        },
      });
    }
    return cols;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canAct, canMessage, canSeeFile, canAvatars, avatars, canKick, canBan, kick, ban, t]);

  if (!selectedConfigId || !selectedSid) return <EmptyState icon={Users} title={t('pages.noServerSelected')} />;
  if (isLoading) return <PageLoader />;
  if (error && !data) return <LoadError error={error} />;

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">{t('nav.items.clients')}</h1>
          <p className="text-sm text-muted-foreground mt-0.5">{t('pages.clients.onlineCount', { count: clients.length })}</p>
        </div>
      </div>

      {canBulk && selected.length > 0 && (
        <div className="card-hero flex flex-wrap items-center gap-3 rounded-md border border-primary/30 bg-primary/5 px-4 py-2.5">
          <span className="text-sm font-medium">{t('pages.clients.selectedCount', { count: selected.length })}</span>
          <div className="flex-1" />
          {canMove && (
            <Button size="sm" variant="outline" onClick={() => openBulk('move')}>
              <ArrowRightLeft className="h-3.5 w-3.5 mr-1.5" /> {t('pages.clients.move')}
            </Button>
          )}
          {canKick && (
            <Button size="sm" variant="outline" onClick={() => openBulk('kick')}>
              <LogOut className="h-3.5 w-3.5 mr-1.5" /> {t('pages.clients.kick')}
            </Button>
          )}
          {canBan && (
            <Button size="sm" variant="outline" onClick={() => openBulk('ban')}>
              <Ban className="h-3.5 w-3.5 mr-1.5" /> {t('pages.clients.ban')}
            </Button>
          )}
          {canDescribe && (
            <Button size="sm" variant="outline" onClick={() => openBulk('describe')}>
              <Pencil className="h-3.5 w-3.5 mr-1.5" /> {t('pages.clients.describe')}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={clearSelection}>
            <X className="h-3.5 w-3.5 mr-1.5" /> {t('common.clear')}
          </Button>
        </div>
      )}

      <BulkUndoList />

      <DataTable
        columns={columns}
        data={clients}
        searchKey="client_nickname"
        searchPlaceholder={t('pages.clients.searchPlaceholder')}
        searchValue={search}
        enableRowSelection={canBulk}
        getRowId={(c: any) => String(c.clid)}
        onSelectionChange={setSelected}
        selectionResetKey={selectionResetKey}
      />

      <DeleteAvatarDialog owner={avatarOwner} onClose={() => setAvatarOwner(null)} />

      <ClientActionDialog
        kind={dialog?.kind ?? null}
        targets={dialog?.targets ?? []}
        channels={channels}
        channelsError={channelData ? null : channelsError}
        onClose={() => setDialog(null)}
        onDone={clearSelection}
      />
    </div>
  );
}
