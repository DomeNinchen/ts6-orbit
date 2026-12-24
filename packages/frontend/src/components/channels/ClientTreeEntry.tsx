import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleDot, Terminal } from 'lucide-react';
import { isBuiltinIconId, normalizeIconId } from '@ts6/common';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { IconImage } from '@/components/icons/IconImage';
import { MuteIcon, PresenceIcon, StatusIcon, isIdle } from '@/components/shared/ClientStatusIcons';
import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { ClientTreeCard, useClientActions, useClientTree, type TreeActionKind } from './ClientTreeCard';

/** Server group icons shown next to a name before the rest fold into "+N" (his choice, #527). */
export const MAX_GROUP_ICONS = 5;

export interface TreeClient {
  clid: number;
  cid: number;
  nickname: string;
  isQuery: boolean;
  away: boolean;
  awayMessage: string;
  inputMuted: boolean;
  outputMuted: boolean;
  recording: boolean;
  /** client_idle_time; TS6 reports it in milliseconds. */
  idleMs: number;
  servergroups: number[];
  uid: string;
  cldbid: number;
  version: string;
  platform: string;
  /** Only in the list for admins (the backend asks TeamSpeak for -ip only then). */
  ip: string;
}

export interface TreeGroup {
  sgid: number;
  name: string;
  iconId: number;
  sortid: number;
}

/** One clientlist row (-away -voice -times -groups) as the tree uses it. */
export function toTreeClient(c: Record<string, unknown>): TreeClient {
  return {
    clid: Number(c.clid),
    cid: Number(c.cid),
    nickname: String(c.client_nickname || '?'),
    isQuery: String(c.client_type) === '1',
    away: Number(c.client_away) === 1,
    awayMessage: String(c.client_away_message ?? ''),
    inputMuted: Number(c.client_input_muted) === 1,
    outputMuted: Number(c.client_output_muted) === 1,
    recording: Number(c.client_is_recording) === 1,
    idleMs: Number(c.client_idle_time) || 0,
    servergroups: String(c.client_servergroups ?? '').split(',').map(Number).filter((n) => n > 0),
    uid: String(c.client_unique_identifier ?? ''),
    cldbid: Number(c.client_database_id) || 0,
    version: String(c.client_version ?? ''),
    platform: String(c.client_platform ?? ''),
    ip: String(c.connection_client_ip ?? ''),
  };
}

/** servergrouplist rows by sgid. */
export function toTreeGroups(list: unknown): Map<number, TreeGroup> {
  const map = new Map<number, TreeGroup>();
  if (!Array.isArray(list)) return map;
  for (const g of list) {
    const sgid = Number(g.sgid);
    map.set(sgid, { sgid, name: String(g.name ?? sgid), iconId: normalizeIconId(g.iconid), sortid: Number(g.sortid) || 0 });
  }
  return map;
}

/** The client's groups in the server's own order (sortid, then id), the way TeamSpeak lists them. */
export function clientGroups(client: TreeClient, groups: Map<number, TreeGroup>): TreeGroup[] {
  return client.servergroups
    .map((id) => groups.get(id))
    .filter((g): g is TreeGroup => !!g)
    .sort((a, b) => a.sortid - b.sortid || a.sgid - b.sgid);
}

interface ClientTreeEntryProps {
  client: TreeClient;
  depth: number;
  idleAfterMs: number;
}

/** Hover delay before the card opens, and grace time to move the pointer onto it. */
const OPEN_DELAY_MS = 400;
const CLOSE_DELAY_MS = 200;

export function ClientTreeEntry({ client, depth, idleAfterMs }: ClientTreeEntryProps) {
  const { t } = useTranslation();
  // Groups are empty when the role may not read server groups: then no icons, and nothing asked for.
  const { groups, run } = useClientTree();
  const actions = useClientActions(client);
  const [cardOpen, setCardOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const byHover = useRef(false);
  const menuOpen = useRef(false);
  const schedule = (open: boolean, ms: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => { byHover.current = open; setCardOpen(open); }, ms);
  };
  // A card opened by pointing closes again when the pointer leaves; one opened by click, tap or
  // keyboard stays until closed. Mouse only: on touch the tap opens it, and a synthetic hover must not.
  const pinned = cardOpen && !byHover.current;
  const hoverIn = (e: React.PointerEvent) => { if (e.pointerType === 'mouse' && !pinned && !menuOpen.current) schedule(true, OPEN_DELAY_MS); };
  const hoverOut = (e: React.PointerEvent) => { if (e.pointerType === 'mouse' && !pinned) schedule(false, CLOSE_DELAY_MS); };
  const toggleByClick = () => {
    clearTimeout(timer.current);
    const keep = cardOpen && byHover.current;
    byHover.current = false;
    setCardOpen(keep || !cardOpen);
  };
  const act = (kind: TreeActionKind) => {
    clearTimeout(timer.current);
    setCardOpen(kind === 'info');
    if (kind !== 'info') run(kind, client);
  };
  const idle = isIdle(client, idleAfterMs);

  const withIcon = clientGroups(client, groups).filter((g) => g.iconId > 0 && !isBuiltinIconId(g.iconId));
  const shown = withIcon.slice(0, MAX_GROUP_ICONS);
  const hidden = withIcon.length - shown.length;

  return (
    <ContextMenu onOpenChange={(o) => { menuOpen.current = o; if (o) { clearTimeout(timer.current); setCardOpen(false); } }}>
    <ContextMenuTrigger asChild>
    <div
      className={cn('col-span-full grid grid-cols-subgrid py-0.5 px-2 text-xs text-muted-foreground rounded-xs hover:bg-muted/20 data-[state=open]:bg-muted/30', idle && 'opacity-70')}
      style={{ paddingLeft: `calc(var(--indent) * ${depth} + 28px)` }}
    >
    {/* Only the name column of the tree's grid (Channels.tsx), so the group icons end before the channel numbers; a phone has no room for that and keeps the whole row. */}
    <div className="col-span-full sm:col-span-1 flex items-center gap-1.5 min-w-0">
      {/* Presence is the main symbol; audio and recording follow as small extras. */}
      {client.isQuery
        ? <StatusIcon icon={Terminal} label={t('pages.channels.status.query')} className="text-muted-foreground" />
        : <PresenceIcon client={client} idleAfterMs={idleAfterMs} />}
      <Popover open={cardOpen} onOpenChange={(o) => { clearTimeout(timer.current); byHover.current = false; setCardOpen(o); }}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="truncate text-left rounded-xs hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
            onPointerEnter={hoverIn}
            onPointerLeave={hoverOut}
            onClick={(e) => { e.preventDefault(); toggleByClick(); }}
            aria-haspopup="dialog"
          >
            {client.nickname}
          </button>
        </PopoverTrigger>
        <PopoverContent
          collisionPadding={8}
          className="w-80 max-h-(--radix-popover-content-available-height) overflow-y-auto"
          onPointerEnter={hoverIn}
          onPointerLeave={hoverOut}
          onOpenAutoFocus={(e) => { if (byHover.current) e.preventDefault(); /* a glance by pointing keeps the focus where it is */ }}
        >
          <ClientTreeCard client={client} onAction={act} />
        </PopoverContent>
      </Popover>
      {client.isQuery && <Badge variant="outline" className="text-[8px] px-1 py-0 h-3.5">{t('pages.channels.query')}</Badge>}
      <MuteIcon client={client} />
      {client.recording && <StatusIcon small icon={CircleDot} label={t('pages.channels.status.recording')} className="text-red-700 dark:text-red-500" />}
      {shown.length > 0 && (
        <span className="ml-auto flex items-center gap-0.5 shrink-0">
          {shown.map((g) => (
            <Tooltip key={g.sgid}>
              <TooltipTrigger asChild>
                <span className="inline-flex"><IconImage iconId={g.iconId} size={14} alt={g.name} /></span>
              </TooltipTrigger>
              <TooltipContent>{g.name}</TooltipContent>
            </Tooltip>
          ))}
          {hidden > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span tabIndex={0} className="text-[10px] font-mono-data text-muted-foreground/80 px-0.5" aria-label={t('pages.channels.status.moreGroups', { count: hidden, names: withIcon.map((g) => g.name).join(', ') })}>
                  +{hidden}
                </span>
              </TooltipTrigger>
              <TooltipContent>
                <ul className="space-y-0.5">{withIcon.map((g) => <li key={g.sgid}>{g.name}</li>)}</ul>
              </TooltipContent>
            </Tooltip>
          )}
        </span>
      )}
    </div>
    </div>
    </ContextMenuTrigger>
    <ContextMenuContent>
      <ContextMenuLabel>{client.nickname}</ContextMenuLabel>
      <ContextMenuSeparator />
      {actions.map((a) => (
        <ContextMenuItem key={a.kind} onSelect={() => setTimeout(() => act(a.kind), 0)} className={a.destructive ? 'text-destructive focus:text-destructive' : undefined}>
          <a.icon /> {a.label}
        </ContextMenuItem>
      ))}
    </ContextMenuContent>
    </ContextMenu>
  );
}
