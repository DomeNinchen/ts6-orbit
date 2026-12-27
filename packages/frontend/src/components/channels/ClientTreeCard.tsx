import { createContext, useContext, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { LucideIcon } from 'lucide-react';
import { ArrowRightLeft, Ban, Copy, FolderOpen, Info, LogOut, MessageSquare, Shield, UserRound, Zap } from 'lucide-react';
import { isBuiltinIconId } from '@ts6/common';
import { copy } from '@/lib/copy';
import { useAuthStore } from '@/stores/auth.store';
import { useClientDbDetails } from '@/hooks/use-client-database';
import { formatBytes } from '@/lib/utils';
import { formatDateTime } from '@/components/client-database/format';
import { IconImage } from '@/components/icons/IconImage';
import { Button } from '@/components/ui/button';
import { clientGroups, type TreeClient, type TreeGroup } from './ClientTreeEntry';
import { errorReason } from '@/lib/ts-errors';

export type TreeActionKind = 'message' | 'poke' | 'move' | 'info' | 'groups' | 'profile' | 'file' | 'kick' | 'ban';

export interface TreeAction { kind: TreeActionKind; label: string; icon: LucideIcon; destructive?: boolean }

/** What the tree's client rows need from the page: the dialogs live there once, not in every row. */
export interface ClientTreeContextValue {
  groups: Map<number, TreeGroup>;
  channelName: (cid: number) => string;
  run: (kind: Exclude<TreeActionKind, 'info'>, client: TreeClient) => void;
}
export const ClientTreeContext = createContext<ClientTreeContextValue | null>(null);
export const useClientTree = () => useContext(ClientTreeContext)!;

/**
 * The actions this role may take on this client. A query client is a service, not a person:
 * a poke or message reaches nobody, a kick only drops a connection that reconnects (this app's
 * own among them), and groups and bans are ruled out for it - so it only gets info and move.
 */
export function useClientActions(client: TreeClient): TreeAction[] {
  const { t } = useTranslation();
  const can = useAuthStore((s) => s.can);
  const person = !client.isQuery;
  const all: Array<TreeAction & { allowed: boolean }> = [
    { kind: 'message', label: t('pages.channels.actions.message'), icon: MessageSquare, allowed: person && can('clients.message') },
    { kind: 'poke', label: t('pages.channels.actions.poke'), icon: Zap, allowed: person && can('clients.message') },
    { kind: 'move', label: t('pages.channels.actions.move'), icon: ArrowRightLeft, allowed: can('clients.move') },
    { kind: 'info', label: t('pages.channels.actions.info'), icon: Info, allowed: true },
    { kind: 'groups', label: t('pages.channels.actions.groups'), icon: Shield, allowed: person && can('groups.members') && can('groups.view') },
    { kind: 'profile', label: t('pages.channels.actions.profile'), icon: UserRound, allowed: person && can('clients.database') },
    { kind: 'file', label: t('pages.moderation.file'), icon: FolderOpen, allowed: person && !!client.uid && can('moderation.view') },
    { kind: 'kick', label: t('pages.channels.actions.kick'), icon: LogOut, allowed: person && can('clients.kick'), destructive: true },
    { kind: 'ban', label: t('pages.channels.actions.ban'), icon: Ban, allowed: person && can('clients.ban'), destructive: true },
  ];
  return all.filter((a) => a.allowed);
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-2 min-w-0">
      <dt className="w-24 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

/** Profile data from the client database: asked for only with clients.database, only while the card is open. */
function ProfileRows({ cldbid }: { cldbid: number }) {
  const { t } = useTranslation();
  const { data, isLoading, isError, error } = useClientDbDetails(cldbid);
  if (isLoading) return <p className="text-muted-foreground">{t('common.loading')}</p>;
  if (isError || !data) return <p className="text-muted-foreground">{t('pages.clientDatabase.detail.loadFailed')}: {errorReason(error, t)}</p>;
  const p = data.profile;
  return (
    <>
      <Row label={t('pages.clientDatabase.detail.firstSeen')}>{formatDateTime(p.created)}</Row>
      <Row label={t('pages.clientDatabase.columns.connections')}><span className="font-mono-data">{p.totalConnections}</span></Row>
      <Row label={t('pages.channels.card.traffic')}>
        <span className="font-mono-data">{formatBytes(data.traffic.totalUp)} / {formatBytes(data.traffic.totalDown)}</span>
      </Row>
      {p.description && <Row label={t('pages.clientDatabase.columns.description')}>{p.description}</Row>}
    </>
  );
}

export function ClientTreeCard({ client, onAction }: { client: TreeClient; onAction: (kind: TreeActionKind) => void }) {
  const { t } = useTranslation();
  const { groups, channelName } = useClientTree();
  const canDatabase = useAuthStore((s) => s.can('clients.database'));
  const actions = useClientActions(client).filter((a) => a.kind !== 'info');
  const memberOf = clientGroups(client, groups);
  const idleMinutes = Math.floor(client.idleMs / 60000);


  return (
    <div className="space-y-3 text-xs">
      <div>
        <p className="text-sm font-semibold break-all">{client.nickname}</p>
        <p className="text-muted-foreground">
          {client.isQuery ? t('pages.channels.status.query') : client.away ? t('pages.channels.status.away') : t('common.online')}
          {' · '}{t('pages.channels.status.idle', { count: idleMinutes })}
        </p>
        {client.away && client.awayMessage && <p className="mt-0.5 italic break-words">{client.awayMessage}</p>}
      </div>

      <dl className="space-y-1">
        <Row label={t('pages.clientDatabase.columns.uid')}>
          <span className="inline-flex items-start gap-1">
            <span className="font-mono-data break-all">{client.uid || '-'}</span>
            {client.uid && (
              <button type="button" onClick={() => copy(client.uid)} aria-label={t('common.copy')} className="shrink-0 rounded-xs p-0.5 hover:bg-muted">
                <Copy className="h-3 w-3" />
              </button>
            )}
          </span>
        </Row>
        <Row label={t('pages.clientDatabase.columns.dbId')}><span className="font-mono-data">{client.cldbid}</span></Row>
        <Row label={t('pages.channels.card.channel')}>{channelName(client.cid)}</Row>
        <Row label={t('pages.channels.card.version')}>{client.version || '-'}</Row>
        <Row label={t('pages.channels.card.platform')}>{client.platform || '-'}</Row>
        {client.ip && <Row label={t('pages.channels.card.ip')}><span className="font-mono-data">{client.ip}</span></Row>}
        {memberOf.length > 0 && (
          <Row label={t('pages.channels.card.groups')}>
            <span className="flex flex-wrap gap-1">
              {memberOf.map((g) => (
                <span key={g.sgid} className="inline-flex items-center gap-1 rounded-xs bg-muted/60 px-1 py-0.5">
                  {g.iconId > 0 && !isBuiltinIconId(g.iconId) && <IconImage iconId={g.iconId} size={12} alt="" />}
                  {g.name}
                </span>
              ))}
            </span>
          </Row>
        )}
        {canDatabase && !client.isQuery && <ProfileRows cldbid={client.cldbid} />}
      </dl>

      {actions.length > 0 && (
        <div className="flex flex-wrap gap-1 border-t pt-2">
          {actions.map((a) => (
            <Button
              key={a.kind}
              size="sm"
              variant="ghost"
              className={a.destructive ? 'h-7 px-2 text-xs text-destructive hover:text-destructive' : 'h-7 px-2 text-xs'}
              onClick={() => onAction(a.kind)}
            >
              <a.icon className="h-3.5 w-3.5 mr-1" /> {a.label}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
