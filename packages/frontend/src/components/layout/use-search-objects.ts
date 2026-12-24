import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Users, UserX, Database, Hash, Shield, ShieldCheck, Bot, Music, type LucideIcon } from 'lucide-react';
import { clientDatabaseApi } from '@/api/client-database.api';
import { useServerStore } from '@/stores/server.store';
import { isMusicBotOnServer } from '@/lib/server-scope';
import { useAuthStore } from '@/stores/auth.store';
import { useSelectedServer, useVirtualServers } from '@/hooks/use-servers';
import { clientsApi } from '@/api/clients.api';
import { channelsApi } from '@/api/channels.api';
import { groupsApi } from '@/api/groups.api';
import { botsApi } from '@/api/bots.api';
import { musicBotsApi } from '@/api/music.api';
import type { ClientDbSearchParams, UserPermission } from '@ts6/common';

export interface SearchEntry {
  id: string;
  /** Visible name first; see searchEntries. */
  terms: string[];
  label: string;
  hint: string;
  icon: LucideIcon;
  to: string;
}

export interface ObjectGroup {
  key: string;
  label: string;
  items: SearchEntry[];
}

const list = (data: unknown): any[] => (Array.isArray(data) ? data : []);

/**
 * The selected server's objects for the global search. A type is loaded only while the search is
 * open, only when the user may open its page (`visiblePages`, the sidebar's own filter) and read
 * its list route, and with the same query keys as the pages - a fresh page cache is reused, and the
 * search never polls on its own (no refetchInterval).
 */
export function useSearchObjects(open: boolean, visiblePages: Set<string>): { groups: ObjectGroup[]; noWebQuery: boolean } {
  const { t } = useTranslation();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const { server, hasWebQuery } = useSelectedServer();
  const can = useAuthStore((st) => st.can);
  useAuthStore((st) => st.user?.permissions);
  const may = (page: string, permission?: UserPermission) =>
    open && visiblePages.has(page) && (!permission || can(permission));
  const vs = !!c && !!s;
  // Fetched when the window opens (unless the cache is under 30 s old), never again while it stays open.
  const once = { refetchInterval: false, staleTime: 30_000 } as const;

  const clients = useQuery({ queryKey: ['clients', c, s], queryFn: () => clientsApi.list(c!, s!), enabled: vs && may('/clients', 'server.view'), ...once });
  const channels = useQuery({ queryKey: ['channels', c, s], queryFn: () => channelsApi.list(c!, s!), enabled: vs && may('/channels', 'server.view'), ...once });
  const serverGroups = useQuery({ queryKey: ['server-groups', c, s], queryFn: () => groupsApi.serverGroups(c!, s!), enabled: vs && may('/server-groups', 'groups.view'), ...once });
  const channelGroups = useQuery({ queryKey: ['channel-groups', c, s], queryFn: () => groupsApi.channelGroups(c!, s!), enabled: vs && may('/channel-groups', 'groups.members'), ...once });
  const flows = useQuery({ queryKey: ['bots'], queryFn: botsApi.list, enabled: may('/bots', 'server.view'), ...once });
  const virtualServers = useVirtualServers();
  const musicBots = useQuery({ queryKey: ['music-bots'], queryFn: musicBotsApi.list, enabled: !!c && may('/music-bots'), ...once });

  // Object ids carry the connection and virtual server, so a recent entry never resolves to another server's object.
  const at = `${c}:${s}`;
  const show = (page: string, data: unknown) => (visiblePages.has(page) ? list(data) : []);
  // Memoised on the data: the search re-runs on every key and hover, the mapping need not.
  const groups = useMemo<ObjectGroup[]>(() => [
    {
      key: 'clients',
      label: t('nav.search.types.clients'),
      // Voice clients only, like the Clients page; the database id stays the same across reconnects.
      items: show('/clients', clients.data).filter((cl) => String(cl.client_type) === '0').map((cl) => ({
        id: `client:${at}:${cl.client_database_id}`,
        terms: [String(cl.client_nickname ?? '')],
        label: String(cl.client_nickname ?? ''),
        hint: t('nav.search.types.client'),
        icon: Users,
        to: `/clients?q=${encodeURIComponent(String(cl.client_nickname ?? ''))}`,
      })),
    },
    {
      key: 'channels',
      label: t('nav.search.types.channels'),
      items: show('/channels', channels.data).map((ch) => ({
        id: `channel:${at}:${ch.cid}`,
        terms: [String(ch.channel_name ?? '')],
        label: String(ch.channel_name ?? ''),
        hint: t('nav.search.types.channel'),
        icon: Hash,
        to: `/channels?cid=${ch.cid}`,
      })),
    },
    {
      key: 'server-groups',
      label: t('nav.items.serverGroups'),
      items: show('/server-groups', serverGroups.data).map((g) => ({
        id: `sgroup:${at}:${g.sgid}`,
        terms: [String(g.name ?? '')],
        label: String(g.name ?? ''),
        hint: t('nav.search.types.serverGroup'),
        icon: Shield,
        to: `/server-groups?sgid=${g.sgid}`,
      })),
    },
    {
      key: 'channel-groups',
      label: t('nav.items.channelGroups'),
      items: show('/channel-groups', channelGroups.data).map((g) => ({
        id: `cgroup:${at}:${g.cgid}`,
        terms: [String(g.name ?? '')],
        label: String(g.name ?? ''),
        hint: t('nav.search.types.channelGroup'),
        icon: ShieldCheck,
        to: `/channel-groups?cgid=${g.cgid}`,
      })),
    },
    {
      key: 'flows',
      label: t('nav.items.botFlows'),
      // The list holds every server the user may see; the search stays on the selected virtual server.
      // The store may hold the sid as text ("1"), the flow list as a number.
      items: show('/bots', flows.data).filter((f) => Number(f.serverConfigId) === Number(c) && Number(f.virtualServerId) === Number(s)).map((f) => ({
        id: `flow:${f.id}`,
        terms: [String(f.name ?? '')],
        label: String(f.name ?? ''),
        hint: t('nav.search.types.flow'),
        icon: Bot,
        to: `/bots/${f.id}`,
      })),
    },
    {
      key: 'music-bots',
      label: t('nav.items.musicBots'),
      items: show('/music-bots', musicBots.data).filter((b) => isMusicBotOnServer(b, c, s, list(virtualServers.data))).map((b) => ({
        id: `musicbot:${b.id}`,
        terms: [String(b.name ?? ''), String(b.nickname ?? '')],
        label: String(b.name ?? ''),
        hint: t('nav.search.types.musicBot'),
        icon: Music,
        to: `/music-bots?bot=${b.id}`,
      })),
    },
  ], [clients.data, channels.data, serverGroups.data, channelGroups.data, flows.data, musicBots.data, virtualServers.data, at, c, s, visiblePages, t]);
  return { groups, noWebQuery: !!server && !hasWebQuery };
}

/** How many offline profiles the search lists; each one costs TeamSpeak a clientdbinfo call. */
const OFFLINE_LIMIT = 8;
/** A TeamSpeak unique id: base64 ending in "=" (sha1: 28 characters, TS6 sha256: 44). */
const UID_PATTERN = /^[A-Za-z0-9+/]{26,43}=$/;

/** The text once typing has paused for `ms`. */
function useSettled(text: string, ms: number): string {
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(text), ms);
    return () => clearTimeout(timer);
  }, [text, ms]);
  return settled;
}

/**
 * Offline clients from the client database: asked only after typing pauses for 300 ms, from three
 * characters on, for users who may open the Client Database page. One search asks TeamSpeak at most
 * 1 + OFFLINE_LIMIT commands; a text already searched comes from the cache.
 */
export function useOfflineClientSearch(open: boolean, query: string, visiblePages: Set<string>, onlineCldbids: Set<string>) {
  const { t } = useTranslation();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const can = useAuthStore((st) => st.can);
  useAuthStore((st) => st.user?.permissions);
  const text = useSettled(query.trim(), 300);
  const allowed = open && !!c && !!s && visiblePages.has('/client-database') && can('clients.database');
  const params: ClientDbSearchParams = { mode: UID_PATTERN.test(text) ? 'uid' : 'name', query: text, limit: OFFLINE_LIMIT };
  const search = useQuery({
    queryKey: ['client-database-search', c, s, params],
    queryFn: () => clientDatabaseApi.search(c!, s!, params),
    enabled: allowed && text.length >= 3,
    staleTime: 60_000,
    retry: false,
  });
  const at = `${c}:${s}`;
  const settledNow = text === query.trim();
  const result = allowed && settledNow && text.length >= 3 ? search.data : undefined;
  // Profiles already listed as online clients are left out here.
  const items: SearchEntry[] = (result?.entries ?? [])
    .filter((p) => !onlineCldbids.has(`client:${at}:${p.cldbid}`))
    .map((p) => ({
      id: `offline:${at}:${p.cldbid}`,
      terms: [p.nickname],
      label: p.nickname,
      hint: t('nav.search.types.offlineClient'),
      icon: UserX,
      to: `/client-database?cldbid=${p.cldbid}`,
    }));
  if (result && result.matchCount > result.entries.length) {
    items.push({
      id: `offline-all:${at}:${text}`,
      terms: [],
      // TeamSpeak stops counting at 50 matches.
      label: t('nav.search.offlineAll', { count: result.truncated && result.matchCount >= 50 ? '50+' : result.matchCount }),
      hint: '',
      icon: Database,
      to: `/client-database?q=${encodeURIComponent(text)}${params.mode === 'uid' ? '&mode=uid' : ''}`,
    });
  }
  return {
    group: { key: 'offline', label: t('nav.search.types.offlineClients'), items } as ObjectGroup,
    searching: allowed && text.length >= 3 && (search.isFetching || !settledNow),
  };
}
