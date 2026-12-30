import { useMemo } from 'react';
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import {
  buildBanIndex,
  toBan,
  type ClientDbBanRequest,
  type ClientDbGroupsOverview,
  type ClientDbListPage,
  type ClientDbProfile,
  type ClientDbSearchParams,
} from '@ts6/common';
import { clientDatabaseApi } from '../api/client-database.api';
import { groupsApi } from '../api/groups.api';
import { useServerStore } from '../stores/server.store';
import { CLIENT_INFO_COLUMNS, useClientDatabaseViewStore } from '../stores/client-database.store';
import { useBans } from './use-bans';
import { useClients } from './use-clients';

/** Profiles per request; also the size of the "load more" step. */
export const CLIENT_DB_BLOCK = 200;

const LIST_KEY = 'client-database-list';

/**
 * The client database, newest profiles first, one block per page. Every page counts the profiles
 * already loaded as its offset, so "load more" reaches back towards the oldest profile.
 */
export function useClientDbList() {
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const withClient = useWithClientInfo();
  return useInfiniteQuery({
    queryKey: [LIST_KEY, c, s, withClient],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => clientDatabaseApi.list(c!, s!, pageParam, CLIENT_DB_BLOCK, withClient),
    // Switching a version/OS column on starts over from the newest block; the old list stays meanwhile.
    placeholderData: keepPreviousData,
    getNextPageParam: (lastPage, allPages) => {
      const loaded = allPages.reduce((n, page) => n + page.entries.length, 0);
      return lastPage.entries.length > 0 && loaded < lastPage.total ? loaded : undefined;
    },
    enabled: !!c && !!s,
    // Re-reading every block that is loaded on each visit could be dozens of requests; the page's
    // Refresh button starts over from the newest block instead.
    staleTime: Infinity,
  });
}

/** All loaded blocks as one list without duplicates (a profile that joined meanwhile can shift a block boundary), newest first. */
export function flattenClientDbPages(data: InfiniteData<ClientDbListPage> | undefined): ClientDbProfile[] {
  if (!data) return [];
  const byId = new Map<number, ClientDbProfile>();
  for (const page of data.pages) for (const profile of page.entries) byId.set(profile.cldbid, profile);
  return [...byId.values()].sort((a, b) => b.cldbid - a.cldbid);
}

/** A version or OS column is shown, so the list and search read those along (they cost a lookup per block). */
function useWithClientInfo(): boolean {
  return useClientDatabaseViewStore((v) => v.visibleColumns.some((id) => CLIENT_INFO_COLUMNS.includes(id)));
}

export function useClientDbSearch(params: ClientDbSearchParams | null) {
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const withClient = useWithClientInfo();
  return useQuery({
    queryKey: ['client-database-search', c, s, params, withClient],
    queryFn: () => clientDatabaseApi.search(c!, s!, params!, withClient),
    placeholderData: (previous, query) => (query && query.queryKey[3] === params ? previous : undefined),
    enabled: !!c && !!s && !!params,
    staleTime: 0,
    retry: false,
  });
}

export function useClientDbDetails(cldbid: number | null) {
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return useQuery({
    queryKey: ['client-database-details', c, s, cldbid],
    queryFn: () => clientDatabaseApi.details(c!, s!, cldbid!),
    enabled: !!c && !!s && cldbid !== null,
    staleTime: 0,
    retry: false,
  });
}

/** The server's ban rules, prepared for matching profiles against them (shares the Bans page's query). */
export function useClientDbBanIndex() {
  const { data, isLoading, error } = useBans();
  const rules = useMemo(() => (Array.isArray(data) ? data.map((row) => toBan(row)) : []), [data]);
  const index = useMemo(() => buildBanIndex(rules), [rules]);
  return { rules, index, isLoading, error: data ? null : error };
}

/** Database ids of the clients connected right now (the live list refreshes every few seconds). */
export function useOnlineDbIds(): Set<number> {
  const { data } = useClients();
  return useMemo(
    () => new Set(
      (Array.isArray(data) ? data : [])
        .filter((client: any) => String(client.client_type) === '0')
        .map((client: any) => Number(client.client_database_id)),
    ),
    [data],
  );
}

export function useBanProfiles() {
  const qc = useQueryClient();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return useMutation({
    mutationFn: (request: ClientDbBanRequest) => clientDatabaseApi.ban(c!, s!, request),
    onSuccess: () => {
      // The ban list is what the highlighting is computed from, and a banned client that was online is gone.
      qc.invalidateQueries({ queryKey: ['bans'] });
      qc.invalidateQueries({ queryKey: ['clients'] });
      qc.invalidateQueries({ queryKey: ['bulk-undo'] });
      qc.invalidateQueries({ queryKey: ['client-database-details'] });
    },
  });
}

export function useDeleteProfiles() {
  const qc = useQueryClient();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return useMutation({
    mutationFn: ({ cldbids, skipBackup }: { cldbids: number[]; skipBackup?: boolean }) => clientDatabaseApi.remove(c!, s!, cldbids, skipBackup),
    onSuccess: (result) => {
      const gone = new Set(result.deleted);
      if (gone.size > 0) {
        // A block still on its way would bring the deleted profiles back with its answer. Not awaited: "Load all"
        // would ask for its next block in between.
        void qc.cancelQueries({ queryKey: [LIST_KEY, c, s], predicate: (q) => !!q.state.data });
        // Drop the deleted profiles from the blocks already loaded instead of re-reading all of them.
        qc.setQueriesData<InfiniteData<ClientDbListPage>>({ queryKey: [LIST_KEY, c, s] }, (old) =>
          old && {
            ...old,
            pages: old.pages.map((page) => ({
              total: Math.max(0, page.total - gone.size),
              entries: page.entries.filter((profile) => !gone.has(profile.cldbid)),
            })),
          });
        qc.invalidateQueries({ queryKey: ['client-database-search'] });
        qc.invalidateQueries({ queryKey: ['client-database-details'] });
      }
    },
  });
}

const GROUPS_KEY = 'client-database-groups';

/** The server groups group mode can change, with who is in each. Read when group mode is switched on. */
export function useClientDbGroups(enabled: boolean) {
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return useQuery({
    queryKey: [GROUPS_KEY, c, s],
    queryFn: () => clientDatabaseApi.groups(c!, s!),
    enabled: enabled && !!c && !!s,
    // Switching group mode off and on again should show who is in the groups now, not what it was.
    staleTime: 0,
    retry: false,
  });
}

function withMembership(overview: ClientDbGroupsOverview, sgid: number, cldbid: number, member: boolean): ClientDbGroupsOverview {
  const current = overview.members[sgid] ?? [];
  const next = member
    ? (current.includes(cldbid) ? current : [...current, cldbid])
    : current.filter((id) => id !== cldbid);
  return { ...overview, members: { ...overview.members, [sgid]: next } };
}

export interface GroupMembershipChange {
  sgid: number;
  cldbid: number;
  /** true = put the profile into the group, false = take it out. */
  member: boolean;
}

/** Adds a profile to or removes it from a server group. The checkbox flips at once and flips back if TeamSpeak refuses. */
export function useChangeGroupMembership() {
  const qc = useQueryClient();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const key = [GROUPS_KEY, c, s];
  return useMutation({
    mutationFn: ({ sgid, cldbid, member }: GroupMembershipChange) =>
      member
        ? groupsApi.addServerGroupMember(c!, s!, sgid, cldbid)
        : groupsApi.removeServerGroupMember(c!, s!, sgid, cldbid),
    onMutate: async ({ sgid, cldbid, member }) => {
      // A read that is still in flight would otherwise land on top of the change.
      await qc.cancelQueries({ queryKey: key });
      qc.setQueryData<ClientDbGroupsOverview>(key, (old) => old && withMembership(old, sgid, cldbid, member));
    },
    // Undo exactly this change, not a snapshot: other toggles may have happened since.
    onError: (_err, { sgid, cldbid, member }) => {
      qc.setQueryData<ClientDbGroupsOverview>(key, (old) => old && withMembership(old, sgid, cldbid, !member));
    },
    onSuccess: (_data, { sgid }) => {
      qc.invalidateQueries({ queryKey: ['server-group-members', c, s, sgid] });
      qc.invalidateQueries({ queryKey: ['client-database-details'] });
    },
  });
}

/**
 * Drops every block but the newest and reads that one again. The page keeps showing what it has
 * meanwhile (a full reset would swap the whole page for the loading screen and lose the search bar's input).
 */
export function useRefreshClientDbList() {
  const qc = useQueryClient();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return () => {
    // Only the list on screen is read again; the other one (with or without version and OS) starts over when it is shown next.
    qc.removeQueries({ queryKey: [LIST_KEY, c, s], type: 'inactive' });
    qc.setQueriesData<InfiniteData<ClientDbListPage>>({ queryKey: [LIST_KEY, c, s] }, (old) =>
      old && { pages: old.pages.slice(0, 1), pageParams: old.pageParams.slice(0, 1) });
    return qc.refetchQueries({ queryKey: [LIST_KEY, c, s] });
  };
}
