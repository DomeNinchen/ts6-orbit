import { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { useQuery, useQueries, useMutation, useQueryClient } from '@tanstack/react-query';
import { normalizeIconId, OVERVIEW_TIER_RANK, resolvePermissionOverview, WHATIF_MAX_CHANGES, type WhatIfChange, type WhatIfWho } from '@ts6/common';
import { permissionsApi } from '@/api/permissions.api';
import { useServerStore } from '@/stores/server.store';
import { useAuthStore } from '@/stores/auth.store';
import { AutomaticGroupsPanel } from '@/components/permissions/AutomaticGroupsPanel';
import { WhyPanel, type SourceInfo, type WhyPrefill } from '@/components/permissions/WhyPanel';
import type { ExplainRow } from '@/api/permissions.api';
import { IconImage } from '@/components/icons/IconImage';
import { IconPickerDialog } from '@/components/icons/IconPickerDialog';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { LoadError, LoadingSpinner, PageLoader } from '@/components/shared/LoadingSpinner';
import { HeightArea, HeightSelect } from '@/components/shared/AreaHeight';
import { EmptyState } from '@/components/shared/EmptyState';
import { OnlineDot } from '@/components/shared/OnlineDot';
import { RowButton } from '@/components/shared/RowButton';
import { cn } from '@/lib/utils';
import { errorReason } from '@/lib/ts-errors';
import {
  Lock, Search, ChevronRight, ChevronDown, Shield, Users, Hash, User, UserCog, Save,
  X, Check, Minus, Plus, Columns3, Upload, FileText, Layers, ListChecks, FileInput, AlertTriangle,
  Image as ImageIcon, HelpCircle, FlaskConical,
} from 'lucide-react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

// Permission categories based on TS3 naming convention
const PERM_CATEGORY_KEYS = [
  'b_virtualserver', 'b_serverinstance', 'b_serverquery', 'b_channel', 'b_client', 'b_group', 'b_ft',
  'i_channel', 'i_group', 'i_client', 'i_ft', 'i_max', 'i_needed',
] as const;

function getPermCategories(t: TFunction): Record<string, string> {
  return {
    ...Object.fromEntries(PERM_CATEGORY_KEYS.map((k) => [k, t(`pages.permissions.categories.${k}`)])),
    other: t('pages.permissions.categories.other'),
  };
}

function getCategoryKey(permsid: string): string {
  // Match longest prefix first
  const prefixes = [...PERM_CATEGORY_KEYS].sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (permsid.startsWith(prefix)) return prefix;
  }
  return 'other';
}

type PermLayer = 'server-group' | 'channel-group' | 'channel' | 'client' | 'channel-client';

interface PermDef {
  permid: number;
  permsid: string;
  permdesc: string;
}

interface PermValue {
  permsid: string;
  permvalue: number;
  permnegated: number;
  permskip: number;
}

interface PendingChange {
  permsid: string;
  permvalue: number;
  permnegated: number;
  permskip: number;
  action: 'set' | 'remove';
}

function getLayers(t: TFunction): { key: PermLayer; label: string; singularLabel: string; icon: React.ElementType }[] {
  return [
    { key: 'server-group', label: t('pages.permissions.layers.serverGroups'), singularLabel: t('pages.permissions.layers.serverGroup'), icon: Shield },
    { key: 'channel-group', label: t('pages.permissions.layers.channelGroups'), singularLabel: t('pages.permissions.layers.channelGroup'), icon: Users },
    { key: 'channel', label: t('pages.permissions.layers.channel'), singularLabel: t('pages.permissions.layers.channel'), icon: Hash },
    { key: 'client', label: t('pages.permissions.layers.client'), singularLabel: t('pages.permissions.layers.client'), icon: User },
    { key: 'channel-client', label: t('pages.permissions.layers.clientInChannel'), singularLabel: t('pages.permissions.layers.clientInChannel'), icon: UserCog },
  ];
}

// How permoverview labels each row's source. The id fields differ per tier:
// channel groups report the CHANNEL in id1 and the group in id2, and
// channel-client reports channel then client. That was read off a real
// server's responses rather than assumed - permfind, by contrast, reports
// channel groups with id1=0, so the two commands genuinely disagree there.
//
// `rank` is the tier number from TeamSpeak's own permission documentation,
// the copy shipped alongside the server itself (doc/server/permissiondoc.txt),
// which is the authority here: a higher tier overwrites a lower one. Be aware
// that documentation found online sometimes states a different, incompatible
// order (client highest, channel-client third) - that order is wrong, and an
// earlier version of this file shipped it before the bundled docs settled it.
function getOverviewTierOf(t: TFunction): Record<number, { rank: number; key: PermLayer; label: string }> {
  const byKey = Object.fromEntries(getLayers(t).map((l) => [l.key, l]));
  return {
    0: { rank: 1, key: 'server-group', label: byKey['server-group'].singularLabel },
    1: { rank: 2, key: 'client', label: byKey['client'].singularLabel },
    2: { rank: 3, key: 'channel', label: byKey['channel'].singularLabel },
    3: { rank: 4, key: 'channel-group', label: byKey['channel-group'].singularLabel },
    4: { rank: 5, key: 'channel-client', label: byKey['channel-client'].singularLabel },
  };
}

// Entity keys are strings everywhere on this page. For the 4 "flat list"
// layers it's just the numeric id as a string; for channel-client (no
// server-wide list command exists - you must already know the pair) it's
// "{cid}:{cldbid}".
function fetchPerms(layer: PermLayer, c: number, s: number, key: string) {
  if (layer === 'channel-client') {
    const [cid, cldbid] = key.split(':').map(Number);
    return permissionsApi.channelClientPerms(c, s, cid, cldbid);
  }
  const id = Number(key);
  switch (layer) {
    case 'server-group': return permissionsApi.serverGroupPerms(c, s, id);
    case 'channel-group': return permissionsApi.channelGroupPerms(c, s, id);
    case 'channel': return permissionsApi.channelPerms(c, s, id);
    case 'client': return permissionsApi.clientPerms(c, s, id);
  }
}

function applyPermSet(layer: PermLayer, c: number, s: number, key: string, ch: PendingChange) {
  if (layer === 'channel-client') {
    const [cid, cldbid] = key.split(':').map(Number);
    // channelclientaddperm only takes permsid/permvalue - no negate/skip
    return permissionsApi.addChannelClientPerm(c, s, cid, cldbid, { permsid: ch.permsid, permvalue: ch.permvalue });
  }
  const id = Number(key);
  const data = { permsid: ch.permsid, permvalue: ch.permvalue, permnegated: ch.permnegated, permskip: ch.permskip };
  switch (layer) {
    case 'server-group': return permissionsApi.addServerGroupPerm(c, s, id, data);
    case 'channel-group': return permissionsApi.addChannelGroupPerm(c, s, id, data);
    case 'channel': return permissionsApi.addChannelPerm(c, s, id, data);
    case 'client': return permissionsApi.addClientPerm(c, s, id, data);
  }
}

function applyPermRemove(layer: PermLayer, c: number, s: number, key: string, permsid: string) {
  if (layer === 'channel-client') {
    const [cid, cldbid] = key.split(':').map(Number);
    return permissionsApi.delChannelClientPerm(c, s, cid, cldbid, { permsid });
  }
  const id = Number(key);
  switch (layer) {
    case 'server-group': return permissionsApi.delServerGroupPerm(c, s, id, { permsid });
    case 'channel-group': return permissionsApi.delChannelGroupPerm(c, s, id, { permsid });
    case 'channel': return permissionsApi.delChannelPerm(c, s, id, { permsid });
    case 'client': return permissionsApi.delClientPerm(c, s, id, { permsid });
  }
}

export default function Permissions() {
  const { t } = useTranslation();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const qc = useQueryClient();
  const layers = useMemo(() => getLayers(t), [t]);
  const permCategories = useMemo(() => getPermCategories(t), [t]);
  const overviewTierOf = useMemo(() => getOverviewTierOf(t), [t]);

  const [layer, setLayer] = useState<PermLayer>('server-group');
  const supportsNegateSkip = layer !== 'channel-client';
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const entityKey = selectedIds.size === 1 ? [...selectedIds][0] : null;
  const bulkMode = selectedIds.size > 1;
  const [compareMode, setCompareMode] = useState(false);
  const [showDifferingOnly, setShowDifferingOnly] = useState(false);
  const [compareChanges, setCompareChanges] = useState<Map<string, Map<string, PendingChange>>>(new Map());
  const [search, setSearch] = useState('');
  const [showModifiedOnly, setShowModifiedOnly] = useState(false);
  const [showOffline, setShowOffline] = useState(false);
  const [entitySearch, setEntitySearch] = useState('');
  const [expandedCats, setExpandedCats] = useState<Set<string>>(new Set());
  const [changes, setChanges] = useState<Map<string, PendingChange>>(new Map());

  // channel-client only: which channel is currently picked in the "add a
  // pair" form, and display names for pairs already added to selectedIds
  const [ccChannel, setCcChannel] = useState('');
  const [ccNames, setCcNames] = useState<Map<string, { channelName: string; clientName: string }>>(new Map());

  // Compare mode: curated row set (starts at "power" permissions, grown via
  // Add Perm), file-loaded read-only comparison columns (Add Target), and
  // the currently-pinned reference cell for the relative color scheme.
  const [permLabelMode, setPermLabelMode] = useState<'simple' | 'advanced'>('advanced');
  const [comparePermIds, setComparePermIds] = useState<Set<string> | null>(null);
  const [showAddPerm, setShowAddPerm] = useState(false);
  const [addPermSearch, setAddPermSearch] = useState('');
  const [addPermCat, setAddPermCat] = useState('all');
  const [fileTargets, setFileTargets] = useState<{ id: string; name: string; permissions: Map<string, PermValue> }[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [colorPivot, setColorPivot] = useState<{ colKey: string; permsid: string } | null>(null);

  // Set Multiple Permissions: tick several permissions in the editor list,
  // then give them all a value in one step. Booleans and integers are set
  // separately, since a single selection can easily contain both and one
  // shared number would be meaningless for a boolean.
  const [multiSelect, setMultiSelect] = useState(false);
  const [selectedPerms, setSelectedPerms] = useState<Set<string>>(new Set());
  const [showSetMultiple, setShowSetMultiple] = useState(false);
  const [multiBoolOn, setMultiBoolOn] = useState(true);
  const [multiIntValue, setMultiIntValue] = useState('');
  const [multiSkip, setMultiSkip] = useState(false);
  const [multiNegate, setMultiNegate] = useState(false);

  // Import Permission File: read a previously exported group file and write
  // its permissions onto whatever is selected right now, in any of the 5
  // tiers - not just into a newly created group like the Groups pages do.
  const [importGroups, setImportGroups] = useState<{ name: string; permissions: PermValue[] }[] | null>(null);
  const [importGroupIdx, setImportGroupIdx] = useState(0);
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge');
  const importInputRef = useRef<HTMLInputElement>(null);

  // i_icon_id's visual picker: which value it should write into when a
  // choice is made - the single/bulk-apply editor, or one Compare column.
  const [iconPickerFor, setIconPickerFor] = useState<{ mode: 'single' } | { mode: 'compare'; colKey: string } | null>(null);

  // Find Permission: a reverse lookup (pick a permission, see everywhere it's
  // assigned across all 5 tiers). Sits alongside the tier tabs rather than
  // being one of them - it replaces the whole select/edit layout while active.
  // The tier tabs edit permissions; Find and Overview replace that whole
  // layout with their own, so they're modes rather than a sixth/seventh tier.
  // Automatic Groups is the odd one out: it edits server group *templates*
  // instance-wide, not one entity's permissions, and is admin-only.
  const [mode, setMode] = useState<'edit' | 'find' | 'overview' | 'why' | 'automatic'>('edit');
  const [whyPrefill, setWhyPrefill] = useState<WhyPrefill | undefined>();
  const findMode = mode === 'find';
  const overviewMode = mode === 'overview';
  // "Why?" (R11) needs the same lists as the overview to name clients, groups and channels.
  const whyMode = mode === 'why';
  const namesNeeded = overviewMode || whyMode;
  const automaticMode = mode === 'automatic';
  const isAdmin = useAuthStore((st) => st.user?.role === 'admin');
  const setFindMode = (on: boolean) => setMode(on ? 'find' : 'edit');
  const [findPermsid, setFindPermsid] = useState('');
  const [findSearch, setFindSearch] = useState('');
  // Permission Overview: one client, in one channel, with every tier that
  // contributes to each of their permissions.
  const [ovClient, setOvClient] = useState<string>('');
  const [ovChannel, setOvChannel] = useState<string>('');
  const [ovSearch, setOvSearch] = useState('');
  // Set only immediately before a layer change that a result click triggers,
  // so the layer-reset effect below can select the jumped-to entity instead of
  // clearing the selection it just made.
  const jumpRef = useRef<{ layer: PermLayer; key: string; ccName?: { channelName: string; clientName: string } } | null>(null);

  const toggleEntitySelect = useCallback((key: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });
    setChanges(new Map());
    setCompareChanges(new Map());
  }, []);

  // Fetch all permission definitions
  const { data: permDefs, isLoading: loadingDefs, error: defsError } = useQuery({
    queryKey: ['perm-defs', c, s],
    queryFn: () => permissionsApi.list(c!, s!),
    enabled: !!c && !!s,
  });

  // Fetch entity lists for selectors. Find mode needs all of them at once, to
  // turn the bare ids permfind returns back into real names.
  const { data: serverGroups, error: serverGroupsError } = useQuery({
    queryKey: ['server-groups', c, s],
    queryFn: () => permissionsApi.serverGroups(c!, s!),
    enabled: !!c && !!s && (layer === 'server-group' || findMode || namesNeeded),
  });
  const { data: channelGroups, error: channelGroupsError } = useQuery({
    queryKey: ['channel-groups', c, s],
    queryFn: () => permissionsApi.channelGroups(c!, s!),
    enabled: !!c && !!s && (layer === 'channel-group' || findMode || namesNeeded),
  });
  const { data: channels, error: channelsError } = useQuery({
    queryKey: ['channels-for-perms', c, s],
    queryFn: () => permissionsApi.channels(c!, s!),
    enabled: !!c && !!s && (layer === 'channel' || layer === 'channel-client' || findMode || namesNeeded),
  });
  const { data: clients, isLoading: clientsListLoading, error: clientsError } = useQuery({
    queryKey: ['clients-for-perms', c, s],
    queryFn: () => permissionsApi.clients(c!, s!),
    enabled: !!c && !!s && (layer === 'client' || layer === 'channel-client' || findMode || namesNeeded),
  });
  const { data: offlineClients, isLoading: offlineListLoading, error: offlineError } = useQuery({
    queryKey: ['clients-db-for-perms', c, s],
    queryFn: () => permissionsApi.clientsDatabase(c!, s!),
    // Always in find/overview mode - a permission can sit on a client who
    // isn't online, and an overview is just as valid for an offline client.
    enabled: !!c && !!s && (((layer === 'client' || layer === 'channel-client') && showOffline) || findMode || namesNeeded),
  });

  // Fetch current entity permissions
  const { data: entityPerms, isLoading: loadingPerms, error: permsError } = useQuery({
    queryKey: ['entity-perms', c, s, layer, entityKey],
    queryFn: () => (c && s && entityKey ? fetchPerms(layer, c, s, entityKey) : []),
    enabled: !!c && !!s && !!entityKey,
  });

  // Reset entity when layer changes - unless the change came from clicking a
  // Find Permission result, in which case select what was clicked instead.
  useEffect(() => {
    const jump = jumpRef.current;
    jumpRef.current = null;
    setChanges(new Map());
    setCompareChanges(new Map());
    setCompareMode(false);
    setCcChannel('');
    setComparePermIds(null);
    setFileTargets([]);
    setColorPivot(null);
    setMultiSelect(false);
    setSelectedPerms(new Set());
    if (jump && jump.layer === layer) {
      setSelectedIds(new Set([jump.key]));
      setCcNames(jump.ccName ? new Map([[jump.key, jump.ccName]]) : new Map());
    } else {
      setSelectedIds(new Set());
      setCcNames(new Map());
    }
  }, [layer]);
  // Compare only makes sense with 2+ selected - drop out of it otherwise
  useEffect(() => { if (!bulkMode) setCompareMode(false); }, [bulkMode]);
  // Compare edits one cell at a time by design, so a ticked multi-selection
  // would have nothing to act on there - leave the mode when Compare opens.
  useEffect(() => { if (compareMode) { setMultiSelect(false); setSelectedPerms(new Set()); } }, [compareMode]);

  // Fetch each selected entity's permissions whenever 2+ are selected - for
  // Compare, and for Bulk Apply so its rows can show what the selection
  // actually holds (shares its query key with the single-entity fetch above,
  // so switching between a single selection and several reuses the cache
  // instead of refetching)
  const compareQueries = useQueries({
    queries: bulkMode
      ? [...selectedIds].map((key) => ({
          queryKey: ['entity-perms', c, s, layer, key],
          queryFn: () => fetchPerms(layer, c!, s!, key),
          enabled: !!c && !!s,
        }))
      : [],
  });
  const compareLoading = bulkMode && compareQueries.some((q) => q.isLoading);
  const shownPermsError = bulkMode ? compareQueries.find((q) => q.error && !q.data)?.error : !entityPerms && permsError;

  // Parse permission definitions into categorized structure
  // TS WebQuery returns { permid, permname, permdesc } — NOT permsid
  const allPerms: PermDef[] = useMemo(() => {
    if (!permDefs || !Array.isArray(permDefs)) return [];
    return permDefs.map((p: any) => ({
      permid: Number(p.permid),
      permsid: p.permname || p.permsid || `permid_${p.permid}`,
      permdesc: p.permdesc || '',
    }));
  }, [permDefs]);
  const whyPermNames = useMemo(() => allPerms.map((p) => p.permsid), [allPerms]);

  // Entering Compare starts with every permission shown (narrow down via
  // Add/Remove Perm), and clears any pinned color reference from a prior visit.
  useEffect(() => {
    if (compareMode) {
      setComparePermIds(new Set(allPerms.map((p) => p.permsid)));
      setColorPivot(null);
    } else {
      setFileTargets([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compareMode]);

  // Build permid → permname lookup (entity perms only return numeric permid)
  const permIdToName = useMemo(() => {
    const map = new Map<number, string>();
    for (const p of allPerms) {
      map.set(p.permid, p.permsid);
    }
    return map;
  }, [allPerms]);

  // Find Permission: permfind only reports WHERE a permission is assigned
  // ({t, id1, id2, p}) and never its value, so each hit's value is fetched
  // separately below - reusing the exact query keys the editor itself uses, so
  // a hit you then open is already cached. The t → tier mapping below was
  // confirmed live against a real server rather than assumed from symmetry:
  // channel groups carry their id in id2, with id1 always 0, unlike every
  // other tier.
  const { data: findRaw, isFetching: findFetching, error: findError } = useQuery({
    queryKey: ['perm-find', c, s, findPermsid],
    queryFn: () => permissionsApi.find(c!, s!, findPermsid),
    enabled: !!c && !!s && !!findPermsid && findMode,
  });

  const findHits = useMemo(() => {
    if (!Array.isArray(findRaw)) return [] as { layer: PermLayer; key: string }[];
    const hits = findRaw
      .map((r: any) => {
        const id1 = String(Number(r.id1));
        const id2 = String(Number(r.id2));
        switch (Number(r.t)) {
          case 0: return { layer: 'server-group' as PermLayer, key: id1 };
          case 1: return { layer: 'client' as PermLayer, key: id1 };
          case 2: return { layer: 'channel' as PermLayer, key: id1 };
          case 3: return { layer: 'channel-group' as PermLayer, key: id2 };
          case 4: return { layer: 'channel-client' as PermLayer, key: `${id1}:${id2}` };
          default: return null;
        }
      })
      .filter((h): h is { layer: PermLayer; key: string } => h !== null);
    const order = layers.map((l) => l.key);
    return hits.sort(
      (a, b) => order.indexOf(a.layer) - order.indexOf(b.layer) || Number(a.key.split(':')[0]) - Number(b.key.split(':')[0]),
    );
  }, [findRaw, layers]);

  const findValueQueries = useQueries({
    queries: findMode
      ? findHits.map((h) => ({
          queryKey: ['entity-perms', c, s, h.layer, h.key],
          queryFn: () => fetchPerms(h.layer, c!, s!, h.key),
          enabled: !!c && !!s,
        }))
      : [],
  });

  // Permission Overview: every tier that contributes to this client's
  // permissions in this channel. Rows carry the value (v/n/s), and the same
  // permission appears once per contributing tier - confirmed live by setting
  // a permission a server group already granted directly on the client too
  // and watching the overview return both rows.
  const { data: overviewRaw, isFetching: overviewFetching, error: overviewError } = useQuery({
    queryKey: ['perm-overview', c, s, ovClient, ovChannel],
    queryFn: () => permissionsApi.overview(c!, s!, Number(ovClient), Number(ovChannel)),
    enabled: !!c && !!s && !!ovClient && !!ovChannel && overviewMode,
  });

  const overviewRows = useMemo(() => {
    if (!Array.isArray(overviewRaw)) return [];
    return (overviewRaw as any[]).map((r) => ({
      tier: overviewTierOf[Number(r.t)] ?? null,
      rank: OVERVIEW_TIER_RANK[Number(r.t)] ?? 0,
      id1: String(Number(r.id1)),
      id2: String(Number(r.id2)),
      permsid: permIdToName.get(Number(r.p)) ?? `permid_${r.p}`,
      permvalue: Number(r.v) || 0,
      permnegated: Number(r.n) || 0,
      permskip: Number(r.s) || 0,
    })).filter((r) => r.tier !== null);
  }, [overviewRaw, permIdToName, overviewTierOf]);

  // Which source applies per permission (tiers, negate, skip as in
  // doc/server/permissiondoc.txt): resolvePermissionOverview in @ts6/common.
  // Every source stays visible in the UI regardless, so the result can be
  // checked by eye rather than taken on trust.
  const overviewResolved = useMemo(() => resolvePermissionOverview(overviewRows), [overviewRows]);

  // Each selected entity's permissions as its own map (Compare and Bulk Apply)
  const compareData = useMemo(() => {
    const map = new Map<string, Map<string, PermValue>>();
    if (!bulkMode) return map;
    [...selectedIds].forEach((key, i) => {
      const raw = compareQueries[i]?.data;
      const inner = new Map<string, PermValue>();
      if (Array.isArray(raw)) {
        for (const p of raw as any[]) {
          const name = p.permsid || p.permname || permIdToName.get(Number(p.permid)) || `permid_${p.permid}`;
          inner.set(name, {
            permsid: name,
            permvalue: Number(p.permvalue) || 0,
            permnegated: Number(p.permnegated) || 0,
            permskip: Number(p.permskip) || 0,
          });
        }
      }
      map.set(key, inner);
    });
    return map;
  }, [bulkMode, selectedIds, compareQueries, permIdToName]);

  // Bulk Apply: what the selection holds per permission. `common` is the one
  // value (with its skip/negate flags) when EVERY selected entity has exactly
  // that, null when they differ or only some have it ("mixed"); `perEntity`
  // keeps each entity's own value, in selection order, for the tooltip. A
  // permission no selected entity has is simply absent from the map.
  const bulkSummary = useMemo(() => {
    const summary = new Map<string, { common: PermValue | null; perEntity: (PermValue | null)[] }>();
    if (!bulkMode) return summary;
    const keys = [...selectedIds];
    const sig = (v: PermValue) => `${v.permvalue}:${v.permnegated}:${v.permskip}`;
    const names = new Set<string>();
    for (const perms of compareData.values()) for (const name of perms.keys()) names.add(name);
    for (const name of names) {
      const perEntity = keys.map((k) => compareData.get(k)?.get(name) ?? null);
      const first = perEntity[0];
      const identical = first !== null && perEntity.every((v) => v !== null && sig(v) === sig(first));
      summary.set(name, { common: identical ? first : null, perEntity });
    }
    return summary;
  }, [bulkMode, selectedIds, compareData]);

  // Compare signatures fold in any not-yet-saved edit too, so "differs" and
  // "only show set" react live while you're editing, not just to the server.
  // Every comparison column, live entities plus file-loaded read-only ones
  const allCompareCols = useMemo(() => [...selectedIds, ...fileTargets.map((t) => t.id)], [selectedIds, fileTargets]);
  const isFileTargetCol = useCallback((colKey: string) => fileTargets.some((t) => t.id === colKey), [fileTargets]);

  // Single source of truth for "what value does this cell currently show" -
  // a pending edit, then live server data, then a file target's own data.
  // A pending removal resolves to null, same as never having been set.
  const getCellValue = useCallback((colKey: string, permsid: string): PermValue | null => {
    const fileTarget = fileTargets.find((t) => t.id === colKey);
    if (fileTarget) return fileTarget.permissions.get(permsid) ?? null;
    const pending = compareChanges.get(colKey)?.get(permsid);
    if (pending) return pending.action === 'remove' ? null : pending;
    return compareData.get(colKey)?.get(permsid) ?? null;
  }, [fileTargets, compareChanges, compareData]);

  const permSignature = useCallback((permsid: string, key: string): string => {
    const v = getCellValue(key, permsid);
    return v ? `${v.permvalue}:${v.permnegated}:${v.permskip}` : 'unset';
  }, [getCellValue]);

  const permDiffers = useCallback((permsid: string): boolean => {
    const sigs = allCompareCols.map((key) => permSignature(permsid, key));
    return new Set(sigs).size > 1;
  }, [allCompareCols, permSignature]);

  const isSetForAny = useCallback((permsid: string): boolean => {
    return allCompareCols.some((key) => getCellValue(key, permsid) !== null);
  }, [allCompareCols, getCellValue]);

  const getCompareEffectiveValue = useCallback((key: string, permsid: string): PendingChange | null => {
    const v = getCellValue(key, permsid);
    return v ? { ...v, action: 'set' } : null;
  }, [getCellValue]);

  // Click a cell to pin it as the reference; every other cell in that same
  // permission row then colors relative to it (blue = pivot itself,
  // teal = lower, lime = same, red = higher, pink = no value).
  const cellColorClass = useCallback((colKey: string, permsid: string): string => {
    if (!colorPivot || colorPivot.permsid !== permsid) return '';
    if (colorPivot.colKey === colKey) return 'bg-blue-500/15 ring-1 ring-inset ring-blue-500';
    const v = getCellValue(colKey, permsid);
    if (!v) return 'bg-pink-500/10';
    const pivotV = getCellValue(colorPivot.colKey, permsid);
    if (!pivotV) return '';
    if (v.permvalue < pivotV.permvalue) return 'bg-teal-500/10';
    if (v.permvalue > pivotV.permvalue) return 'bg-red-500/10';
    return 'bg-lime-500/10';
  }, [colorPivot, getCellValue]);

  // With 3 or fewer entities compared, every row auto-colors by rank
  // instead of needing a click: highest = red, lowest = green, tied or
  // in-between = yellow, unset = pink. Replaces the pivot scheme entirely
  // while active (manual pivot-clicking still updates colorPivot, it's
  // just not read) - with more than 3 entities there's no clean single
  // "highest/lowest" per row across that many columns, so the manual
  // pivot-relative scheme takes over instead.
  const autoRankMode = compareMode && selectedIds.size <= 3;
  const autoRankColorClass = useCallback((colKey: string, permsid: string): string => {
    const v = getCellValue(colKey, permsid);
    if (!v) return 'bg-pink-500/10';
    const values = allCompareCols
      .map((k) => getCellValue(k, permsid)?.permvalue)
      .filter((n): n is number => n !== undefined && n !== null);
    if (values.length < 2) return '';
    const max = Math.max(...values);
    const min = Math.min(...values);
    if (max === min) return 'bg-yellow-500/10';
    if (v.permvalue === max) return 'bg-red-500/10';
    if (v.permvalue === min) return 'bg-green-500/10';
    return 'bg-yellow-500/10';
  }, [allCompareCols, getCellValue]);

  const toggleComparePerm = useCallback((permsid: string) => {
    setComparePermIds((prev) => {
      const next = new Set(prev ?? []);
      next.has(permsid) ? next.delete(permsid) : next.add(permsid);
      return next;
    });
  }, []);

  // Add/Remove Perm dialog: category tabs + search narrow down which perms
  // are offered, "Select all" acts on exactly that narrowed-down set.
  const addPermCatKeys = useMemo(() => {
    const present = new Set(allPerms.map((p) => getCategoryKey(p.permsid)));
    return PERM_CATEGORY_KEYS.filter((k) => present.has(k));
  }, [allPerms]);
  const addPermVisible = useMemo(() => {
    let list = allPerms;
    if (addPermCat !== 'all') list = list.filter((p) => getCategoryKey(p.permsid) === addPermCat);
    if (addPermSearch) {
      const q = addPermSearch.toLowerCase();
      list = list.filter((p) => p.permsid.toLowerCase().includes(q) || p.permdesc.toLowerCase().includes(q));
    }
    return list;
  }, [allPerms, addPermCat, addPermSearch]);
  const allVisibleSelected = addPermVisible.length > 0 && addPermVisible.every((p) => comparePermIds?.has(p.permsid));
  const toggleSelectAllVisible = useCallback(() => {
    setComparePermIds((prev) => {
      const next = new Set(prev ?? []);
      const allSelected = addPermVisible.length > 0 && addPermVisible.every((p) => next.has(p.permsid));
      if (allSelected) addPermVisible.forEach((p) => next.delete(p.permsid));
      else addPermVisible.forEach((p) => next.add(p.permsid));
      return next;
    });
  }, [addPermVisible]);

  const handleLoadFileTarget = useCallback(async (file: File) => {
    try {
      const text = await file.text();
      const payload = JSON.parse(text);
      if (payload.format !== 'ts6manager-group-export' || !Array.isArray(payload.groups)) {
        toast.error(t('pages.permissions.notValidGroupExport'));
        return;
      }
      const loaded = payload.groups.map((g: any, i: number) => ({
        id: `file:${file.name}:${i}:${Date.now()}`,
        name: g.name,
        permissions: new Map<string, PermValue>(
          (g.permissions || []).map((p: any) => [p.permsid, {
            permsid: p.permsid, permvalue: Number(p.permvalue) || 0,
            permnegated: Number(p.permnegated) || 0, permskip: Number(p.permskip) || 0,
          }]),
        ),
      }));
      setFileTargets((prev) => [...prev, ...loaded]);
      toast.success(t('pages.permissions.loadedFromFile', { count: loaded.length }));
    } catch (err) {
      toast.error(t('pages.permissions.failedToReadFile'), { description: errorReason(err, t) });
    }
  }, [t]);

  const removeFileTarget = useCallback((id: string) => {
    setFileTargets((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const setComparePermValue = useCallback((key: string, permsid: string, value: number, negated: number, skip: number) => {
    setCompareChanges((prev) => {
      const next = new Map(prev);
      const inner = new Map(next.get(key) ?? new Map());
      inner.set(permsid, { permsid, permvalue: value, permnegated: negated, permskip: skip, action: 'set' });
      next.set(key, inner);
      return next;
    });
  }, []);

  const removeComparePerm = useCallback((key: string, permsid: string) => {
    setCompareChanges((prev) => {
      const next = new Map(prev);
      const inner = new Map(next.get(key) ?? new Map());
      if (compareData.get(key)?.has(permsid)) {
        inner.set(permsid, { permsid, permvalue: 0, permnegated: 0, permskip: 0, action: 'remove' });
      } else {
        inner.delete(permsid);
      }
      if (inner.size === 0) next.delete(key); else next.set(key, inner);
      return next;
    });
  }, [compareData]);

  // Current perm values as map (keyed by permname/permsid)
  const currentPerms = useMemo(() => {
    const map = new Map<string, PermValue>();
    if (!entityPerms || !Array.isArray(entityPerms)) return map;
    for (const p of entityPerms) {
      // Entity perms may have permsid, permname, or only numeric permid
      const name = p.permsid || p.permname || permIdToName.get(Number(p.permid)) || `permid_${p.permid}`;
      map.set(name, {
        permsid: name,
        permvalue: Number(p.permvalue) || 0,
        permnegated: Number(p.permnegated) || 0,
        permskip: Number(p.permskip) || 0,
      });
    }
    return map;
  }, [entityPerms, permIdToName]);

  // Does the entity - or, in Bulk Apply, at least one of the selected ones -
  // have this permission set? Decides whether a removal is worth staging.
  const isSetOnAny = useCallback(
    (permsid: string) => (bulkMode ? bulkSummary.has(permsid) : currentPerms.has(permsid)),
    [bulkMode, bulkSummary, currentPerms],
  );

  // Categorize permissions
  const categories = useMemo(() => {
    const catMap = new Map<string, PermDef[]>();
    let filtered = search
      ? allPerms.filter((p) => p.permsid.toLowerCase().includes(search.toLowerCase()) || p.permdesc.toLowerCase().includes(search.toLowerCase()))
      : allPerms;

    if (compareMode) {
      // Curated row set (started from "power" permissions, grown via Add
      // Perm) rather than the full list - matches how the reference tool's
      // own Compare view works, instead of "everything, filter it down".
      if (comparePermIds) filtered = filtered.filter((p) => comparePermIds.has(p.permsid));
      if (showModifiedOnly) filtered = filtered.filter((p) => isSetForAny(p.permsid));
      if (showDifferingOnly) filtered = filtered.filter((p) => permDiffers(p.permsid));
    } else if (showModifiedOnly) {
      // "Set" (has an explicit value on this entity - or on at least one of
      // the selected ones in Bulk Apply) OR mid-edit (a pending local change
      // of any kind) - keeps a permission visible while it's being removed
      // instead of yanking it out from under the user.
      filtered = filtered.filter((p) => isSetOnAny(p.permsid) || changes.has(p.permsid));
    }

    for (const perm of filtered) {
      const cat = getCategoryKey(perm.permsid);
      if (!catMap.has(cat)) catMap.set(cat, []);
      catMap.get(cat)!.push(perm);
    }
    return catMap;
  }, [allPerms, search, showModifiedOnly, showDifferingOnly, compareMode, comparePermIds, isSetOnAny, changes, isSetForAny, permDiffers]);

  // Every permission the current search/filters leave visible, flattened out
  // of its categories - what "Select all shown" acts on.
  const visiblePerms = useMemo(() => [...categories.values()].flat(), [categories]);

  // Advanced shows the raw technical permsid (e.g. b_virtualserver_create);
  // Simple shows TeamSpeak's own human-readable permdesc instead where one
  // exists - the mechanical "Needed Powers" permissions have none, so those
  // fall back to the permsid either way. The tooltip always surfaces
  // whichever of the two isn't the current main label.
  const permLabel = useCallback((p: { permsid: string; permdesc: string }): string => {
    if (permLabelMode === 'simple' && p.permdesc) return p.permdesc;
    return p.permsid;
  }, [permLabelMode]);
  const permTooltip = useCallback((p: { permsid: string; permdesc: string }): string => {
    if (permLabelMode === 'simple' && p.permdesc) return p.permsid;
    return p.permdesc || p.permsid;
  }, [permLabelMode]);

  const toggleCat = useCallback((cat: string) => {
    setExpandedCats((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
  }, []);

  const getEffectiveValue = useCallback((permsid: string): PendingChange | null => {
    if (changes.has(permsid)) return changes.get(permsid)!;
    // In Bulk Apply only a value every selected entity shares counts as "the"
    // current value; differing ones are shown as mixed instead
    const current = bulkMode ? bulkSummary.get(permsid)?.common : currentPerms.get(permsid);
    if (current) return { ...current, action: 'set' };
    return null;
  }, [changes, bulkMode, bulkSummary, currentPerms]);

  const setPermValue = useCallback((permsid: string, value: number, negated: number, skip: number) => {
    setChanges((prev) => {
      const next = new Map(prev);
      next.set(permsid, { permsid, permvalue: value, permnegated: negated, permskip: skip, action: 'set' });
      return next;
    });
  }, []);

  const removePerm = useCallback((permsid: string) => {
    setChanges((prev) => {
      const next = new Map(prev);
      if (isSetOnAny(permsid)) {
        next.set(permsid, { permsid, permvalue: 0, permnegated: 0, permskip: 0, action: 'remove' });
      } else {
        next.delete(permsid);
      }
      return next;
    });
  }, [isSetOnAny]);

  // A number field that was emptied. Where the selected entities hold
  // different values, the field only ever showed what was just typed, so
  // emptying it takes that typing back; removing the permission from all of
  // them is the row's own remove button.
  const clearPermValue = useCallback((permsid: string) => {
    const summary = bulkMode ? bulkSummary.get(permsid) : undefined;
    if (summary && !summary.common) {
      setChanges((prev) => {
        const next = new Map(prev);
        next.delete(permsid);
        return next;
      });
      return;
    }
    removePerm(permsid);
  }, [bulkMode, bulkSummary, removePerm]);

  const togglePermSelect = useCallback((permsid: string) => {
    setSelectedPerms((prev) => {
      const next = new Set(prev);
      next.has(permsid) ? next.delete(permsid) : next.add(permsid);
      return next;
    });
  }, []);

  // A ticked selection can mix both types, so the dialog offers a switch for
  // the booleans and a number for the integers and applies only what fits.
  const selectedBoolCount = useMemo(
    () => [...selectedPerms].filter((p) => p.startsWith('b_')).length, [selectedPerms]);
  const selectedIntCount = selectedPerms.size - selectedBoolCount;

  const applyMultiValues = useCallback(() => {
    const intVal = Number.parseInt(multiIntValue);
    const hasInt = !Number.isNaN(intVal);
    setChanges((prev) => {
      const next = new Map(prev);
      for (const permsid of selectedPerms) {
        if (permsid.startsWith('b_')) {
          // Booleans carry no skip/negate anywhere else on this page either
          next.set(permsid, { permsid, permvalue: multiBoolOn ? 1 : 0, permnegated: 0, permskip: 0, action: 'set' });
        } else if (hasInt) {
          next.set(permsid, {
            permsid, permvalue: intVal,
            permnegated: supportsNegateSkip && multiNegate ? 1 : 0,
            permskip: supportsNegateSkip && multiSkip ? 1 : 0,
            action: 'set',
          });
        }
      }
      return next;
    });
    const touched = selectedBoolCount + (hasInt ? selectedIntCount : 0);
    setShowSetMultiple(false);
    toast.success(t('pages.permissions.stagedForApply', { count: touched }));
  }, [multiIntValue, multiBoolOn, multiNegate, multiSkip, selectedPerms, supportsNegateSkip, selectedBoolCount, selectedIntCount, t]);

  const removeMultiPerms = useCallback(() => {
    setChanges((prev) => {
      const next = new Map(prev);
      for (const permsid of selectedPerms) {
        // Only an actually-set permission needs a remove sent to the server;
        // for anything else just drop a staged change, same as removePerm.
        if (isSetOnAny(permsid)) {
          next.set(permsid, { permsid, permvalue: 0, permnegated: 0, permskip: 0, action: 'remove' });
        } else {
          next.delete(permsid);
        }
      }
      return next;
    });
    toast.success(t('pages.permissions.stagedForRemoval', { count: selectedPerms.size }));
  }, [selectedPerms, isSetOnAny, t]);

  const handleImportFileChosen = useCallback(async (file: File) => {
    try {
      const text = await file.text();
      const payload = JSON.parse(text);
      if (payload.format !== 'ts6manager-group-export' || !Array.isArray(payload.groups)) {
        toast.error(t('pages.permissions.notValidPermissionExport'));
        return;
      }
      const groups = payload.groups.map((g: any) => ({
        name: g.name || t('pages.permissions.unnamed'),
        permissions: (g.permissions || [])
          .map((p: any) => ({
            permsid: p.permsid,
            permvalue: Number(p.permvalue) || 0,
            permnegated: Number(p.permnegated) || 0,
            permskip: Number(p.permskip) || 0,
          }))
          .filter((p: PermValue) => !!p.permsid),
      }));
      if (groups.length === 0) {
        toast.error(t('pages.permissions.fileContainsNoGroups'));
        return;
      }
      setImportGroups(groups);
      setImportGroupIdx(0);
      setImportMode('merge');
    } catch (err) {
      toast.error(t('pages.permissions.failedToReadFile'), { description: errorReason(err, t) });
    }
  }, [t]);

  const importMutation = useMutation({
    mutationFn: async () => {
      if (!c || !s || !importGroups || selectedIds.size === 0) return { applied: 0, removed: 0 };
      const src = importGroups[importGroupIdx];
      const inFile = new Set(src.permissions.map((p) => p.permsid));
      let applied = 0;
      let removed = 0;
      for (const key of selectedIds) {
        if (importMode === 'replace') {
          // Read each target's own current set rather than trusting the
          // editor's cached view - in bulk every target differs, and only
          // what a target actually has can be meaningfully removed.
          const existing = await fetchPerms(layer, c, s, key);
          const names = (Array.isArray(existing) ? existing : [])
            .map((p: any) => p.permsid || p.permname || permIdToName.get(Number(p.permid)) || '')
            .filter((n: string) => !!n);
          for (const name of names) {
            if (!inFile.has(name)) {
              await applyPermRemove(layer, c, s, key, name);
              removed++;
            }
          }
        }
        for (const p of src.permissions) {
          await applyPermSet(layer, c, s, key, { ...p, action: 'set' });
          applied++;
        }
      }
      return { applied, removed };
    },
    onSuccess: (r) => {
      toast.success(
        t('pages.permissions.importedIntoTargets', { count: r?.applied ?? 0, targets: selectedIds.size }) +
        (r?.removed ? t('pages.permissions.removedNotInFile', { count: r.removed }) : ''),
      );
      setImportGroups(null);
      setChanges(new Map());
      qc.invalidateQueries({ queryKey: ['entity-perms', c, s, layer] });
    },
    onError: (err) => toast.error(t('pages.permissions.importFailed'), { description: errorReason(err, t) }),
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!c || !s || selectedIds.size === 0) return;
      const toSet = [...changes.values()].filter((ch) => ch.action === 'set');
      const toRemove = [...changes.values()].filter((ch) => ch.action === 'remove');

      for (const key of selectedIds) {
        for (const ch of toSet) await applyPermSet(layer, c, s, key, ch);
        for (const ch of toRemove) await applyPermRemove(layer, c, s, key, ch.permsid);
      }
    },
    onSuccess: () => {
      toast.success(bulkMode ? t('pages.permissions.appliedToEntities', { count: selectedIds.size }) : t('pages.permissions.permissionsSaved'));
      setChanges(new Map());
      qc.invalidateQueries({ queryKey: ['entity-perms', c, s, layer] });
    },
    onError: (err) => toast.error(t('pages.permissions.saveFailed'), { description: errorReason(err, t) }),
  });

  const compareSaveMutation = useMutation({
    mutationFn: async () => {
      if (!c || !s) return;
      for (const [key, entChanges] of compareChanges) {
        for (const ch of entChanges.values()) {
          if (ch.action === 'set') await applyPermSet(layer, c, s, key, ch);
          else await applyPermRemove(layer, c, s, key, ch.permsid);
        }
      }
    },
    onSuccess: () => {
      const n = [...compareChanges.values()].reduce((sum, m) => sum + m.size, 0);
      const entCount = compareChanges.size;
      toast.success(t('pages.permissions.changesSavedAcross', { count: n, entities: entCount }));
      setCompareChanges(new Map());
      qc.invalidateQueries({ queryKey: ['entity-perms', c, s, layer] });
    },
    onError: (err) => toast.error(t('pages.permissions.saveFailed'), { description: errorReason(err, t) }),
  });

  if (!c || !s) return <EmptyState icon={Lock} title={t('pages.noServerSelected')} />;
  if (loadingDefs) return <PageLoader />;
  if (defsError && !permDefs) return <LoadError error={defsError} />;

  // Why the lists to pick from, and the names shown for ids, are missing. Only the lists this view uses:
  // one that failed for another tier keeps its error in the cache.
  const allLists = whyMode || overviewMode || findMode;
  const byClient = layer === 'client' || layer === 'channel-client';
  const listError = ((allLists || layer === 'server-group') && !serverGroups && serverGroupsError)
    || ((allLists || layer === 'channel-group') && !channelGroups && channelGroupsError)
    || ((allLists || layer === 'channel' || layer === 'channel-client') && !channels && channelsError)
    || ((allLists || byClient) && !clients && clientsError)
    || ((allLists || (byClient && showOffline)) && !offlineClients && offlineError);

  const entities = (() => {
    switch (layer) {
      case 'server-group':
        return (Array.isArray(serverGroups) ? serverGroups : []).map((g: any) => ({
          id: String(g.sgid), name: g.name, type: Number(g.type), iconId: normalizeIconId(g.iconid),
        }));
      case 'channel-group':
        return (Array.isArray(channelGroups) ? channelGroups : []).map((g: any) => ({
          id: String(g.cgid), name: g.name, type: Number(g.type), iconId: normalizeIconId(g.iconid),
        }));
      case 'channel':
        return (Array.isArray(channels) ? channels : []).map((ch: any) => ({
          id: String(ch.cid), name: ch.channel_name, type: 0,
        }));
      case 'client':
      case 'channel-client': {
        const online = (Array.isArray(clients) ? clients : [])
          .filter((cl: any) => String(cl.client_type) === '0')
          .map((cl: any) => ({
            id: String(cl.client_database_id), name: cl.client_nickname, type: 0, online: true,
          }));
        if (!showOffline) return online;
        // clientdblist has no client_type - a stray ServerQuery login could
        // theoretically show up here too, but that's a cosmetic edge case.
        const onlineIds = new Set(online.map((o) => o.id));
        const offline = (Array.isArray(offlineClients) ? offlineClients : [])
          .filter((cl: any) => !onlineIds.has(String(cl.cldbid)))
          .map((cl: any) => ({
            id: String(cl.cldbid), name: cl.client_nickname || t('pages.permissions.clientFallback', { id: cl.cldbid }), type: 0, online: false,
          }));
        return [...online, ...offline].sort((a, b) =>
          a.online === b.online ? a.name.localeCompare(b.name) : a.online ? -1 : 1);
      }
      default: return [];
    }
  })().filter((ent: any) =>
    (layer !== 'client' && layer !== 'channel-client') || !entitySearch || ent.name.toLowerCase().includes(entitySearch.toLowerCase()));

  // Overview and "Why?" pick their own client list rather than reusing
  // `entities`, which is scoped to whichever tier tab is active behind the overlay.
  const allClientsForPicker = (() => {
    const online = (Array.isArray(clients) ? clients : [])
      .filter((cl: any) => String(cl.client_type) === '0')
      .map((cl: any) => ({ id: String(cl.client_database_id), name: cl.client_nickname, online: true }));
    const onlineIds = new Set(online.map((o) => o.id));
    const offline = (Array.isArray(offlineClients) ? offlineClients : [])
      .filter((cl: any) => !onlineIds.has(String(cl.cldbid)))
      .map((cl: any) => ({ id: String(cl.cldbid), name: cl.client_nickname || t('pages.permissions.clientFallback', { id: cl.cldbid }), online: false }));
    return [...online, ...offline]
      .sort((a, b) => (a.online === b.online ? a.name.localeCompare(b.name) : a.online ? -1 : 1));
  })();
  const overviewClients = allClientsForPicker
    .filter((cl) => !entitySearch || cl.name.toLowerCase().includes(entitySearch.toLowerCase()));

  const entityName = (key: string): string => {
    if (layer === 'channel-client') {
      const info = ccNames.get(key);
      return info ? `${info.clientName} @ ${info.channelName}` : key;
    }
    return entities.find((e: any) => e.id === key)?.name || key;
  };

  // One line per selected entity with what it holds - the tooltip of a row
  // whose selected entities differ. [S] = skip, [N] = negate.
  const describeMixed = (perEntity: (PermValue | null)[]): string =>
    [...selectedIds].map((key, i) => {
      const v = perEntity[i];
      const flags = v ? `${v.permskip ? ' [S]' : ''}${v.permnegated ? ' [N]' : ''}` : '';
      return `${entityName(key)}: ${v ? `${v.permvalue}${flags}` : t('pages.permissions.notSet')}`;
    }).join('\n');

  // Find Permission needs names for every tier at once, not just the current
  // one, so it can't reuse entityName above (which is scoped to `layer`).
  const channelNameOf = (cid: string) =>
    (Array.isArray(channels) ? channels : []).find((ch: any) => String(ch.cid) === cid)?.channel_name || t('pages.permissions.channelFallback', { id: cid });
  const clientNameOf = (cldbid: string) =>
    (Array.isArray(clients) ? clients : []).find((cl: any) => String(cl.client_database_id) === cldbid)?.client_nickname
    || (Array.isArray(offlineClients) ? offlineClients : []).find((cl: any) => String(cl.cldbid) === cldbid)?.client_nickname
    || t('pages.permissions.clientFallback', { id: cldbid });

  const findHitName = (hit: { layer: PermLayer; key: string }): string => {
    switch (hit.layer) {
      case 'server-group':
        return (Array.isArray(serverGroups) ? serverGroups : []).find((g: any) => String(g.sgid) === hit.key)?.name || t('pages.permissions.serverGroupFallback', { id: hit.key });
      case 'channel-group':
        return (Array.isArray(channelGroups) ? channelGroups : []).find((g: any) => String(g.cgid) === hit.key)?.name || t('pages.permissions.channelGroupFallback', { id: hit.key });
      case 'channel':
        return channelNameOf(hit.key);
      case 'client':
        return clientNameOf(hit.key);
      case 'channel-client': {
        const [cid, cldbid] = hit.key.split(':');
        return `${clientNameOf(cldbid)} @ ${channelNameOf(cid)}`;
      }
    }
  };

  const overviewSourceName = (row: { tier: { key: PermLayer } | null; id1: string; id2: string }): string => {
    switch (row.tier?.key) {
      case 'server-group':
        return (Array.isArray(serverGroups) ? serverGroups : []).find((g: any) => String(g.sgid) === row.id1)?.name || `#${row.id1}`;
      case 'channel-group': {
        const name = (Array.isArray(channelGroups) ? channelGroups : []).find((g: any) => String(g.cgid) === row.id2)?.name || `#${row.id2}`;
        return `${name} in ${channelNameOf(row.id1)}`;
      }
      case 'channel':
        return channelNameOf(row.id1);
      case 'client':
        return clientNameOf(row.id1);
      case 'channel-client':
        return `${clientNameOf(row.id2)} @ ${channelNameOf(row.id1)}`;
      default:
        return `#${row.id1}`;
    }
  };

  const findValueAt = (i: number): PermValue | null => {
    const raw = findValueQueries[i]?.data;
    if (!Array.isArray(raw)) return null;
    for (const p of raw as any[]) {
      const name = p.permsid || p.permname || permIdToName.get(Number(p.permid));
      if (name === findPermsid) {
        return {
          permsid: findPermsid,
          permvalue: Number(p.permvalue) || 0,
          permnegated: Number(p.permnegated) || 0,
          permskip: Number(p.permskip) || 0,
        };
      }
    }
    return null;
  };

  // Open a result in the editor. Setting the layer normally wipes the
  // selection via the reset effect, so hand the target over through jumpRef
  // for it to apply instead - except when the layer isn't changing at all, in
  // which case that effect never runs and the selection is set directly.
  const jumpToHit = (hit: { layer: PermLayer; key: string }) => {
    const ccName = hit.layer === 'channel-client'
      ? (() => {
          const [cid, cldbid] = hit.key.split(':');
          return { channelName: channelNameOf(cid), clientName: clientNameOf(cldbid) };
        })()
      : undefined;
    setFindMode(false);
    if (hit.layer !== layer) {
      jumpRef.current = { layer: hit.layer, key: hit.key, ccName };
      setLayer(hit.layer);
    } else if (!(selectedIds.size === 1 && selectedIds.has(hit.key))) {
      // Jumping back to the entity already open keeps its unsaved edits (e.g. after "Why? with these changes")
      setSelectedIds(new Set([hit.key]));
      if (ccName) setCcNames((prev) => new Map(prev).set(hit.key, ccName));
      setChanges(new Map());
      setCompareChanges(new Map());
    }
  };

  // "Why?" names each deciding overview row like the overview does, and opens it in the editor.
  // A channel group row carries the channel in id1 and the group in id2; channel-client is cid:cldbid.
  const describeExplainSource = (row: ExplainRow): SourceInfo => {
    const tier = overviewTierOf[row.t];
    const id1 = String(row.id1), id2 = String(row.id2);
    const key = tier.key === 'channel-group' ? id2 : tier.key === 'channel-client' ? `${id1}:${id2}` : id1;
    return { tierLabel: tier.label, name: overviewSourceName({ tier, id1, id2 }), hit: { layer: tier.key, key } };
  };
  // R11 stage 4: the unsaved edits of one server group or client go to the Why? tab as planned changes.
  // Only these two layers: channel groups and channel permissions are not simulated.
  const whyEditId = !compareMode && !bulkMode && selectedIds.size === 1 ? [...selectedIds][0] : null;
  // Layers whose entry is a client (the button asks whether it acts or is the target); the others are one button
  const whyPerClient = layer === 'client' || layer === 'channel-client';
  const openWhyWithChanges = (who?: WhatIfWho) => {
    if (!whyEditId) return;
    const [ccCid, ccClient] = whyEditId.split(':');
    const planned: WhatIfChange[] = [...changes.values()].map((ch) => {
      const value = ch.action === 'remove' ? null : { permvalue: ch.permvalue, permnegated: !!ch.permnegated, permskip: !!ch.permskip };
      // Client and channel values carry no negate flag in TeamSpeak
      const plain = value && { permvalue: value.permvalue, permskip: value.permskip };
      switch (layer) {
        case 'server-group': return { kind: 'group-perm', sgid: Number(whyEditId), permsid: ch.permsid, value };
        case 'channel-group': return { kind: 'channel-group-perm', cgid: Number(whyEditId), permsid: ch.permsid, value };
        case 'channel': return { kind: 'channel-perm', cid: Number(whyEditId), permsid: ch.permsid, value: plain };
        case 'channel-client': return { kind: 'channel-client-perm', who: who ?? 'actor', cid: Number(ccCid), permsid: ch.permsid, value: plain };
        default: return { kind: 'client-perm', who: who ?? 'actor', permsid: ch.permsid, value: plain };
      }
    });
    const clientId = layer === 'channel-client' ? ccClient : whyEditId;
    setWhyPrefill((prev) => ({ seq: (prev?.seq ?? 0) + 1, changes: planned, ...(who ? { [who]: clientId } : {}) }));
    setMode('why');
  };

  const jumpFromWhy = (hit: SourceInfo['hit'], permsid: string) => {
    if (hit.layer === 'client' || hit.layer === 'channel-client') setShowOffline(true);
    jumpToHit(hit);
    setSearch(permsid);
  };

  const addChannelClientPair = (clientId: string, clientName: string) => {
    if (!ccChannel) return;
    const key = `${ccChannel}:${clientId}`;
    const channelName = (Array.isArray(channels) ? channels : []).find((ch: any) => String(ch.cid) === ccChannel)?.channel_name || ccChannel;
    setSelectedIds((prev) => new Set(prev).add(key));
    setCcNames((prev) => new Map(prev).set(key, { channelName, clientName }));
    setChanges(new Map());
    setCompareChanges(new Map());
  };

  const removeChannelClientPair = (key: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setCcNames((prev) => {
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
    setChanges(new Map());
    setCompareChanges(new Map());
  };

  const activeChangeCount = compareMode
    ? [...compareChanges.values()].reduce((sum, m) => sum + m.size, 0)
    : changes.size;

  return (
    <div className="space-y-4">
      {/* One line from lg on, whatever buttons appear: a second one would push the list down under the
          pointer at the first edit, and the next click would tick another permission. */}
      <div className="flex flex-wrap lg:flex-nowrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h1 className="text-xl font-semibold">{t('pages.permissions.title')}</h1>
          {!whyMode && activeChangeCount === 0 && <HeightSelect settingKey="permissionsHeight" />}
        </div>
        <div className="flex min-w-0 items-center gap-2">
          {bulkMode && (
            <Badge variant="secondary" className="shrink-0 font-mono-data">{t('pages.permissions.entitiesSelected', { count: selectedIds.size })}</Badge>
          )}
          {activeChangeCount > 0 && (
            <>
              <Badge variant="secondary" className="shrink-0 font-mono-data">{t('pages.permissions.changesCount', { count: activeChangeCount })}</Badge>
              {whyEditId && (whyPerClient ? ['actor', 'target'] as const : ['group'] as const).map((role) => (
                <Button key={role} variant="outline" size="sm" className="min-w-0" disabled={changes.size > WHATIF_MAX_CHANGES}
                  title={changes.size > WHATIF_MAX_CHANGES ? t('pages.permissions.why.whatif.missing.tooMany', { max: WHATIF_MAX_CHANGES }) : t(`pages.permissions.why.whatif.fromEditor.${role}`)}
                  onClick={() => openWhyWithChanges(role === 'group' ? undefined : role)}>
                  <FlaskConical className="h-3.5 w-3.5 mr-1" /> <span className="truncate">{t(`pages.permissions.why.whatif.fromEditor.${role}`)}</span>
                </Button>
              ))}
              <Button variant="outline" size="sm" onClick={() => (compareMode ? setCompareChanges(new Map()) : setChanges(new Map()))}>
                <X className="h-3.5 w-3.5 mr-1" /> {t('pages.permissions.discard')}
              </Button>
              <Button
                size="sm"
                onClick={() => (compareMode ? compareSaveMutation.mutate() : saveMutation.mutate())}
                disabled={compareMode ? compareSaveMutation.isPending : saveMutation.isPending}
              >
                <Save className="h-3.5 w-3.5 mr-1" /> {compareMode ? t('pages.permissions.save') : bulkMode ? t('pages.permissions.applyToCount', { count: selectedIds.size }) : t('pages.permissions.save')}
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Layer Tabs */}
      <div className="flex gap-1 p-1 bg-muted/30 rounded-lg w-fit max-w-full overflow-x-auto">
        {layers.map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            onClick={() => { setLayer(key); setFindMode(false); }}
            className={cn(
              'flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors',
              layer === key && !findMode && !automaticMode && !whyMode
                ? 'bg-background text-foreground shadow-[inset_0_-2px_0_var(--color-primary-text)]'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Icon className="h-3.5 w-3.5" />
            {label}
          </button>
        ))}
        <div className="w-px bg-border/50 my-1 mx-1" />
        <button
          onClick={() => setMode('find')}
          className={cn(
            'flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors',
            findMode
              ? 'bg-background text-foreground shadow-[inset_0_-2px_0_var(--color-primary-text)]'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <Search className="h-3.5 w-3.5" />
          {t('pages.permissions.findPermission')}
        </button>
        <button
          onClick={() => setMode('overview')}
          className={cn(
            'flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors',
            overviewMode
              ? 'bg-background text-foreground shadow-[inset_0_-2px_0_var(--color-primary-text)]'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <Layers className="h-3.5 w-3.5" />
          {t('pages.permissions.permissionOverview')}
        </button>
        <button
          onClick={() => setMode('why')}
          className={cn(
            'flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors',
            whyMode
              ? 'bg-background text-foreground shadow-[inset_0_-2px_0_var(--color-primary-text)]'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <HelpCircle className="h-3.5 w-3.5" />
          {t('pages.permissions.why.tab')}
        </button>
        {isAdmin && (
          <button
            onClick={() => setMode('automatic')}
            className={cn(
              'flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors',
              automaticMode
                ? 'bg-background text-foreground shadow-[inset_0_-2px_0_var(--color-primary-text)]'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Shield className="h-3.5 w-3.5" />
            {t('pages.permissions.automatic.tab')}
          </button>
        )}
      </div>

      {allLists && listError && <LoadError error={listError} />}
      {/* Stays mounted while hidden, so a jump to the editor and back keeps the question and answer. */}
      <div className={whyMode ? undefined : 'hidden'}>
        <WhyPanel
          configId={c!}
          sid={s!}
          clients={allClientsForPicker}
          clientsLoading={clientsListLoading || offlineListLoading}
          channels={(Array.isArray(channels) ? channels : []).map((ch: any) => ({ cid: String(ch.cid), name: ch.channel_name }))}
          // Only regular groups take members (templates and query groups do not)
          serverGroups={(Array.isArray(serverGroups) ? serverGroups : []).filter((g: any) => String(g.type) === '1')
            .map((g: any) => ({ sgid: String(g.sgid), name: g.name }))}
          // Only regular channel groups can be given to a client (template groups answer 2560)
          channelGroups={(Array.isArray(channelGroups) ? channelGroups : []).filter((g: any) => String(g.type) === '1')
            .map((g: any) => ({ cgid: String(g.cgid), name: g.name }))}
          permissions={whyPermNames}
          prefill={whyPrefill}
          describeSource={describeExplainSource}
          permDesc={(permsid) => allPerms.find((p) => p.permsid === permsid)?.permdesc ?? ''}
          onJump={jumpFromWhy}
          onShowOverview={(cldbid, cid) => { setOvClient(cldbid); setOvChannel(cid); setMode('overview'); }}
        />
      </div>
      {automaticMode && isAdmin ? (
        <AutomaticGroupsPanel configId={c!} sid={s!} perms={allPerms} />
      ) : whyMode ? null : overviewMode ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Client picker */}
          <Card className="card-hero lg:col-span-3">
            <CardHeader className="pb-2 space-y-2">
              <CardTitle className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                {t('pages.permissions.selectClient')}
              </CardTitle>
              <div className="relative">
                <Search className="absolute left-2 top-2 h-3.5 w-3.5 text-muted-foreground" />
                <Input
                  value={entitySearch}
                  onChange={(e) => setEntitySearch(e.target.value)}
                  placeholder={t('pages.permissions.searchClientsPlaceholder')}
                  className="h-7 pl-7 text-xs"
                />
              </div>
            </CardHeader>
            <CardContent className="p-0">
              <HeightArea settingKey="permissionsHeight" flush>
                <div className="p-2 space-y-0.5">
                  {overviewClients.map((cl) => (
                    <button
                      key={cl.id}
                      onClick={() => setOvClient(cl.id)}
                      className={cn(
                        'w-full text-left px-2.5 py-1.5 rounded-md text-sm transition-colors flex items-center gap-2',
                        ovClient === cl.id ? 'bg-primary/10 text-primary shadow-[inset_2px_0_0_var(--color-primary-text)]' : 'text-foreground hover:bg-muted/50',
                      )}
                    >
                      <OnlineDot online={cl.online} />
                      <span className="truncate flex-1">{cl.name}</span>
                      <span className="text-[10px] font-mono-data text-muted-foreground">#{cl.id}</span>
                    </button>
                  ))}
                  {overviewClients.length === 0 && !listError && (
                    <p className="text-xs text-muted-foreground text-center py-4">{t('pages.permissions.noClientsFound')}</p>
                  )}
                </div>
              </HeightArea>
            </CardContent>
          </Card>

          {/* Resolved permissions */}
          <Card className="card-hero lg:col-span-9">
            <CardHeader className="pb-2">
              <div className="flex items-center justify-between gap-3">
                <CardTitle className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                  {t('pages.permissions.permissionOverview')}
                </CardTitle>
                <div className="flex items-center gap-2">
                  <Select value={ovChannel} onValueChange={setOvChannel}>
                    <SelectTrigger className="h-8 text-xs w-56"><SelectValue placeholder={t('pages.permissions.choosePlaceholder')} /></SelectTrigger>
                    <SelectContent>
                      {(Array.isArray(channels) ? channels : []).map((ch: any) => (
                        <SelectItem key={ch.cid} value={String(ch.cid)}>{ch.channel_name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <div className="relative w-56">
                    <Search className="absolute left-2 top-2 h-3.5 w-3.5 text-muted-foreground" />
                    <Input
                      value={ovSearch}
                      onChange={(e) => setOvSearch(e.target.value)}
                      placeholder={t('pages.permissions.searchPermissionsPlaceholder')}
                      className="pl-7 h-8 text-xs"
                    />
                  </div>
                </div>
              </div>
              <p className="text-[11px] text-muted-foreground pt-1">
                {t('pages.permissions.overviewExplanation')}
              </p>
            </CardHeader>
            <CardContent className="p-0">
              <HeightArea settingKey="permissionsHeight" flush>
                {!ovClient || !ovChannel ? (
                  <div className="flex items-center justify-center min-h-(--area-height) py-12">
                    <p className="text-sm text-muted-foreground">
                      {!ovClient ? t('pages.permissions.selectClientHint') : t('pages.permissions.chooseChannelHint')}
                    </p>
                  </div>
                ) : overviewFetching ? (
                  <LoadingSpinner className="min-h-(--area-height)" text={t('common.loading')} />
                ) : overviewError && !overviewRaw ? (
                  <div className="p-3"><LoadError error={overviewError} /></div>
                ) : overviewResolved.length === 0 ? (
                  <div className="flex items-center justify-center min-h-(--area-height) py-12">
                    <p className="text-sm text-muted-foreground">{t('pages.permissions.noPermissionsApply')}</p>
                  </div>
                ) : (
                  <div className="px-3 pb-3">
                    <div className="grid grid-cols-12 gap-2 px-2 py-1 text-[10px] text-muted-foreground uppercase tracking-wider">
                      <div className="col-span-6">{t('pages.permissions.colPermission')}</div>
                      <div className="col-span-4">{t('pages.permissions.colComesFrom')}</div>
                      <div className="col-span-2 text-center">{t('pages.permissions.colValue')}</div>
                    </div>
                    {overviewResolved
                      .filter((row) => {
                        if (!ovSearch) return true;
                        const q = ovSearch.toLowerCase();
                        const def = allPerms.find((p) => p.permsid === row.permsid);
                        return row.permsid.toLowerCase().includes(q) || (def?.permdesc.toLowerCase().includes(q) ?? false);
                      })
                      .map((row) => {
                        const def = allPerms.find((p) => p.permsid === row.permsid)
                          ?? { permsid: row.permsid, permdesc: '', permid: 0 };
                        const isBoolean = row.permsid.startsWith('b_');
                        const contested = row.sources.length > 1;
                        return (
                          <div key={row.permsid} className="grid grid-cols-12 gap-2 px-2 py-1.5 rounded-sm text-xs items-start border-t border-border/30">
                            <div className="col-span-6 truncate" title={permTooltip(def)}>
                              <span className={cn('text-[11px]', permLabelMode === 'advanced' && 'font-mono-data')}>
                                {permLabel(def)}
                              </span>
                            </div>
                            <div className="col-span-4 space-y-0.5">
                              <div className="flex items-center gap-1.5">
                                <Badge variant="secondary" className="text-[9px] h-4 px-1.5">{row.winner.tier!.label}</Badge>
                                <span className="truncate text-muted-foreground">{overviewSourceName(row.winner)}</span>
                              </div>
                              {contested && row.sources.filter((sc) => sc !== row.winner).map((sc, i) => (
                                <div key={i} className="flex items-center gap-1.5 line-through">
                                  <span className="text-[9px] text-muted-foreground">{sc.tier!.label}</span>
                                  <span className="truncate text-muted-foreground text-[10px]">{overviewSourceName(sc)}</span>
                                  <span className="font-mono-data text-[10px] text-muted-foreground">{sc.permvalue}</span>
                                </div>
                              ))}
                            </div>
                            <div className="col-span-2 flex items-center justify-center gap-1">
                              {isBoolean && row.winner.permvalue === 1 ? (
                                <Check className={cn('h-3.5 w-3.5', row.winner.permnegated ? 'text-destructive' : 'text-primary')} />
                              ) : (
                                <span className={cn('font-mono-data', row.winner.permnegated && 'text-destructive')}>
                                  {row.winner.permvalue}
                                </span>
                              )}
                              {row.winner.permnegated ? <sup className="text-destructive text-[9px]">N</sup> : null}
                              {row.winner.permskip ? <sup className="text-amber-800 dark:text-amber-400 text-[9px]">S</sup> : null}
                            </div>
                          </div>
                        );
                      })}
                  </div>
                )}
              </HeightArea>
            </CardContent>
          </Card>
        </div>
      ) : findMode ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Permission picker */}
          <Card className="card-hero lg:col-span-3">
            <CardHeader className="pb-2 space-y-2">
              <CardTitle className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                {t('pages.permissions.selectPermission')}
              </CardTitle>
              <div className="relative">
                <Search className="absolute left-2 top-2 h-3.5 w-3.5 text-muted-foreground" />
                <Input
                  value={findSearch}
                  onChange={(e) => setFindSearch(e.target.value)}
                  placeholder={t('pages.permissions.searchPermissionsPlaceholder')}
                  className="h-7 pl-7 text-xs"
                />
              </div>
            </CardHeader>
            <CardContent className="p-0">
              <HeightArea settingKey="permissionsHeight" flush>
                <div className="p-2 space-y-0.5">
                  {allPerms
                    .filter((p) => {
                      if (!findSearch) return true;
                      const q = findSearch.toLowerCase();
                      return p.permsid.toLowerCase().includes(q) || p.permdesc.toLowerCase().includes(q);
                    })
                    .slice(0, 300)
                    .map((p) => (
                      <button
                        key={p.permsid}
                        onClick={() => setFindPermsid(p.permsid)}
                        title={permTooltip(p)}
                        className={cn(
                          'w-full text-left px-2.5 py-1.5 rounded-md text-xs transition-colors truncate',
                          findPermsid === p.permsid ? 'bg-primary/10 text-primary shadow-[inset_2px_0_0_var(--color-primary-text)]' : 'text-foreground hover:bg-muted/50',
                          permLabelMode === 'advanced' && 'font-mono-data',
                        )}
                      >
                        {permLabel(p)}
                      </button>
                    ))}
                </div>
              </HeightArea>
            </CardContent>
          </Card>

          {/* Results */}
          <Card className="card-hero lg:col-span-9">
            <CardHeader className="pb-2">
              <CardTitle className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                {findPermsid
                  ? t('pages.permissions.assignmentsOf', { label: permLabel(allPerms.find((p) => p.permsid === findPermsid) ?? { permsid: findPermsid, permdesc: '' }) })
                  : t('pages.permissions.findPermission')}
              </CardTitle>
              <p className="text-[11px] text-muted-foreground pt-1">
                {t('pages.permissions.findExplanation')}
              </p>
            </CardHeader>
            <CardContent className="p-0">
              <HeightArea settingKey="permissionsHeight" flush>
                {!findPermsid ? (
                  <div className="flex items-center justify-center min-h-(--area-height) py-12">
                    <p className="text-sm text-muted-foreground">{t('pages.permissions.selectPermissionHint')}</p>
                  </div>
                ) : findFetching ? (
                  <LoadingSpinner className="min-h-(--area-height)" text={t('common.loading')} />
                ) : findError && !findRaw ? (
                  <div className="p-3"><LoadError error={findError} /></div>
                ) : findHits.length === 0 ? (
                  <div className="flex items-center justify-center min-h-(--area-height) py-12">
                    <p className="text-sm text-muted-foreground">{t('pages.permissions.notAssignedAnywhere')}</p>
                  </div>
                ) : (
                  <div className="px-3 pb-3">
                    <div className="grid grid-cols-12 gap-2 px-2 py-1 text-[10px] text-muted-foreground uppercase tracking-wider">
                      <div className="col-span-3">{t('pages.permissions.colTier')}</div>
                      <div className="col-span-6">{t('pages.permissions.colAssignedTo')}</div>
                      <div className="col-span-3 text-center">{t('pages.permissions.colValue')}</div>
                    </div>
                    {findHits.map((hit, i) => {
                      const tier = layers.find((l) => l.key === hit.layer)!;
                      const TierIcon = tier.icon;
                      const val = findValueAt(i);
                      const loading = findValueQueries[i]?.isLoading;
                      const isBoolean = findPermsid.startsWith('b_');
                      return (
                        <button
                          key={`${hit.layer}:${hit.key}`}
                          onClick={() => jumpToHit(hit)}
                          className="grid grid-cols-12 gap-2 px-2 py-1.5 rounded-sm text-xs items-center w-full text-left hover:bg-muted/50 transition-colors group"
                          title={t('pages.permissions.openInEditor')}
                        >
                          <div className="col-span-3 flex items-center gap-1.5 text-muted-foreground">
                            <TierIcon className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">{tier.label}</span>
                          </div>
                          <div className="col-span-6 flex items-center gap-1.5 truncate">
                            <span className="truncate">{findHitName(hit)}</span>
                            <span className="text-[10px] font-mono-data text-muted-foreground shrink-0">#{hit.key}</span>
                          </div>
                          <div className="col-span-3 flex items-center justify-center gap-1">
                            {loading ? (
                              <span className="text-muted-foreground">…</span>
                            ) : findValueQueries[i]?.error && !findValueQueries[i].data ? (
                              <LoadError error={findValueQueries[i].error} />
                            ) : !val ? (
                              <span className="text-muted-foreground">–</span>
                            ) : isBoolean ? (
                              <Check className={cn('h-3.5 w-3.5', val.permnegated ? 'text-destructive' : 'text-primary')} />
                            ) : (
                              <span className={cn('font-mono-data', val.permnegated && 'text-destructive')}>
                                {val.permvalue}
                                {val.permskip ? <sup className="text-amber-800 dark:text-amber-400 ml-0.5">S</sup> : null}
                              </span>
                            )}
                            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity" />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </HeightArea>
            </CardContent>
          </Card>
        </div>
      ) : (
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Entity Selector */}
        <Card className="card-hero lg:col-span-3">
          {layer === 'channel-client' ? (
            <>
              <CardHeader className="pb-2 space-y-2">
                <CardTitle className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                  {t('pages.permissions.addClientInChannel')}
                </CardTitle>
                <div>
                  <Label className="text-[10px] text-muted-foreground">{t('pages.permissions.channelLabel')}</Label>
                  <Select value={ccChannel} onValueChange={setCcChannel}>
                    <SelectTrigger className="h-7 text-xs mt-0.5"><SelectValue placeholder={t('pages.permissions.choosePlaceholder')} /></SelectTrigger>
                    <SelectContent>
                      {(Array.isArray(channels) ? channels : []).map((ch: any) => (
                        <SelectItem key={ch.cid} value={String(ch.cid)}>{ch.channel_name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="relative">
                  <Search className="absolute left-2 top-2 h-3.5 w-3.5 text-muted-foreground" />
                  <Input
                    value={entitySearch}
                    onChange={(e) => setEntitySearch(e.target.value)}
                    placeholder={t('pages.permissions.searchClientsPlaceholder')}
                    className="h-7 pl-7 text-xs"
                  />
                </div>
                <div className="flex items-center gap-1.5">
                  <Switch id="show-offline-clients-cc" checked={showOffline} onCheckedChange={setShowOffline} />
                  <Label htmlFor="show-offline-clients-cc" className="text-xs text-muted-foreground cursor-pointer">{t('pages.permissions.showOfflineClients')}</Label>
                </div>
              </CardHeader>
              <CardContent className="p-0">
                <ScrollArea className="h-[260px]">
                  <div className="p-2 space-y-0.5">
                    {entities.map((ent: any) => (
                      <button
                        key={ent.id}
                        disabled={!ccChannel}
                        onClick={() => addChannelClientPair(ent.id, ent.name)}
                        className="w-full text-left px-2.5 py-1.5 rounded-md text-sm transition-colors flex items-center gap-2 text-foreground hover:bg-muted/50 disabled:opacity-40 disabled:cursor-not-allowed"
                        title={!ccChannel ? t('pages.permissions.chooseChannelFirst') : t('pages.permissions.addEntity', { name: ent.name })}
                      >
                        {showOffline && (
                          <OnlineDot online={ent.online} />
                        )}
                        <span className="truncate flex-1">{ent.name}</span>
                        <Plus className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                      </button>
                    ))}
                    {listError ? <LoadError error={listError} /> : entities.length === 0 && (
                      <p className="text-xs text-muted-foreground text-center py-4">{t('pages.permissions.noClientsFound')}</p>
                    )}
                  </div>
                </ScrollArea>
                <div className="border-t border-border/50 p-2">
                  <p className="text-[10px] text-muted-foreground uppercase tracking-wider px-0.5 mb-1">
                    {t('pages.permissions.addedCount', { count: selectedIds.size })}
                  </p>
                  <ScrollArea className="h-[150px]">
                    <div className="space-y-0.5">
                      {[...selectedIds].map((key) => (
                        <div key={key} className="flex items-center gap-1.5 px-2 py-1 rounded-md text-xs bg-muted/30">
                          <span className="truncate flex-1">{entityName(key)}</span>
                          <button onClick={() => removeChannelClientPair(key)}>
                            <X className="h-3 w-3 text-muted-foreground hover:text-destructive" />
                          </button>
                        </div>
                      ))}
                      {selectedIds.size === 0 && (
                        <p className="text-[11px] text-muted-foreground text-center py-2">
                          {t('pages.permissions.pickChannelThenClient')}
                        </p>
                      )}
                    </div>
                  </ScrollArea>
                </div>
              </CardContent>
            </>
          ) : (
            <>
              <CardHeader className="pb-2 space-y-2">
                <CardTitle className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                  {t('pages.permissions.selectLayer', { layer: layers.find((l) => l.key === layer)?.singularLabel })}
                </CardTitle>
                {layer === 'client' && (
                  <>
                    <div className="relative">
                      <Search className="absolute left-2 top-2 h-3.5 w-3.5 text-muted-foreground" />
                      <Input
                        value={entitySearch}
                        onChange={(e) => setEntitySearch(e.target.value)}
                        placeholder={t('pages.permissions.searchClientsPlaceholder')}
                        className="h-7 pl-7 text-xs"
                      />
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Switch id="show-offline-clients" checked={showOffline} onCheckedChange={setShowOffline} />
                      <Label htmlFor="show-offline-clients" className="text-xs text-muted-foreground cursor-pointer">{t('pages.permissions.showOfflineClients')}</Label>
                    </div>
                  </>
                )}
              </CardHeader>
              <CardContent className="p-0">
                <HeightArea settingKey="permissionsHeight" flush>
                  <div className="p-2 space-y-0.5">
                    {entities.map((ent: any) => (
                      <div
                        key={ent.id}
                        className={cn(
                          'w-full text-left px-2.5 py-1.5 rounded-md text-sm transition-colors flex items-center gap-2 cursor-pointer',
                          selectedIds.has(ent.id)
                            ? 'bg-primary/10 text-primary shadow-[inset_2px_0_0_var(--color-primary-text)]'
                            : 'text-foreground hover:bg-muted/50',
                        )}
                        role="presentation"
                        onClick={() => { setSelectedIds(new Set([ent.id])); setChanges(new Map()); setCompareChanges(new Map()); }}
                      >
                        <Checkbox
                          checked={selectedIds.has(ent.id)}
                          onCheckedChange={() => toggleEntitySelect(ent.id)}
                          onClick={(e) => e.stopPropagation()}
                          aria-label={t('pages.permissions.selectForBulkEdit')}
                        />
                        <RowButton aria-pressed={selectedIds.has(ent.id)} className="flex items-center gap-1.5 flex-1">
                          {layer === 'client' && showOffline && (
                            <OnlineDot online={ent.online} />
                          )}
                          {ent.name}
                        </RowButton>
                        {(layer === 'server-group' || layer === 'channel-group') && (
                          <IconImage iconId={ent.iconId} size={16} alt={t('pages.permissions.iconAlt', { name: ent.name })} />
                        )}
                        <span className="text-[10px] font-mono-data text-muted-foreground ml-1">#{ent.id}</span>
                      </div>
                    ))}
                    {listError ? <LoadError error={listError} /> : entities.length === 0 && (
                      <p className="text-xs text-muted-foreground text-center py-4">{t('pages.permissions.noEntitiesFound')}</p>
                    )}
                  </div>
                </HeightArea>
              </CardContent>
            </>
          )}
        </Card>

        {/* Permission Editor */}
        <Card className="card-hero lg:col-span-9">
          <CardHeader className="pb-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                {bulkMode ? (
                  <div className="flex items-center gap-1 p-0.5 bg-muted/30 rounded-md w-fit normal-case">
                    <button
                      onClick={() => setCompareMode(false)}
                      className={cn(
                        'px-2 py-1 rounded-sm text-xs font-medium transition-colors',
                        !compareMode ? 'bg-background text-foreground shadow-[inset_0_-2px_0_var(--color-primary-text)]' : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {t('pages.permissions.bulkApply')}
                    </button>
                    <button
                      onClick={() => { setCompareMode(true); setChanges(new Map()); }}
                      className={cn(
                        'flex items-center gap-1 px-2 py-1 rounded-sm text-xs font-medium transition-colors',
                        compareMode ? 'bg-background text-foreground shadow-[inset_0_-2px_0_var(--color-primary-text)]' : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      <Columns3 className="h-3 w-3" /> {t('pages.permissions.compare')}
                    </button>
                  </div>
                ) : entityKey ? t('pages.permissions.permissionsTitle') : t('pages.permissions.selectAnEntity')}
              </CardTitle>
              {(entityKey || bulkMode) && (
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-1 p-0.5 bg-muted/30 rounded-md w-fit" title={t('pages.permissions.labelModeHint')}>
                    <button
                      onClick={() => setPermLabelMode('advanced')}
                      className={cn(
                        'px-2 py-1 rounded-sm text-xs font-medium transition-colors',
                        permLabelMode === 'advanced' ? 'bg-background text-foreground shadow-[inset_0_-2px_0_var(--color-primary-text)]' : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {t('pages.permissions.advanced')}
                    </button>
                    <button
                      onClick={() => setPermLabelMode('simple')}
                      className={cn(
                        'px-2 py-1 rounded-sm text-xs font-medium transition-colors',
                        permLabelMode === 'simple' ? 'bg-background text-foreground shadow-[inset_0_-2px_0_var(--color-primary-text)]' : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {t('pages.permissions.simple')}
                    </button>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Switch id="show-modified-only" checked={showModifiedOnly} onCheckedChange={setShowModifiedOnly} />
                    <Label htmlFor="show-modified-only" className="text-xs text-muted-foreground cursor-pointer">{t('pages.permissions.onlyShowSet')}</Label>
                  </div>
                  {compareMode && (
                    <div className="flex items-center gap-1.5">
                      <Switch id="show-differing-only" checked={showDifferingOnly} onCheckedChange={setShowDifferingOnly} />
                      <Label htmlFor="show-differing-only" className="text-xs text-muted-foreground cursor-pointer">{t('pages.permissions.onlyShowDiffering')}</Label>
                    </div>
                  )}
                  {compareMode && (
                    <>
                      <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setShowAddPerm(true)}>
                        <Plus className="h-3.5 w-3.5 mr-1" /> {t('pages.permissions.addRemovePerm')}
                      </Button>
                      <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => fileInputRef.current?.click()}>
                        <Upload className="h-3.5 w-3.5 mr-1" /> {t('pages.permissions.addTarget')}
                      </Button>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="application/json"
                        className="hidden"
                        onChange={(e) => { const f = e.target.files?.[0]; if (f) handleLoadFileTarget(f); e.target.value = ''; }}
                      />
                    </>
                  )}
                  {!compareMode && (
                    <>
                      <Button
                        variant={multiSelect ? 'default' : 'outline'}
                        size="sm"
                        className="h-8 text-xs"
                        onClick={() => { setMultiSelect((v) => !v); setSelectedPerms(new Set()); }}
                        title={t('pages.permissions.setMultipleHint')}
                      >
                        <ListChecks className="h-3.5 w-3.5 mr-1" /> {t('pages.permissions.setMultiple')}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8 text-xs"
                        onClick={() => importInputRef.current?.click()}
                        title={t('pages.permissions.importFileHint')}
                      >
                        <FileInput className="h-3.5 w-3.5 mr-1" /> {t('pages.permissions.importFile')}
                      </Button>
                      <input
                        ref={importInputRef}
                        type="file"
                        accept="application/json"
                        className="hidden"
                        onChange={(e) => { const f = e.target.files?.[0]; if (f) handleImportFileChosen(f); e.target.value = ''; }}
                      />
                    </>
                  )}
                  <div className="relative w-64">
                    <Search className="absolute left-2 top-2 h-3.5 w-3.5 text-muted-foreground" />
                    <Input
                      placeholder={t('pages.permissions.searchPermissionsPlaceholder')}
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      className="pl-7 h-8 text-xs"
                    />
                  </div>
                </div>
              )}
            </div>
            {bulkMode && !compareMode && (
              <p className="text-[11px] text-muted-foreground pt-1">
                {t('pages.permissions.bulkApplyHint', { count: selectedIds.size })}
              </p>
            )}
            {compareMode && (
              <p className="text-[11px] text-muted-foreground pt-1">
                {autoRankMode
                  ? t('pages.permissions.compareHintAutoRank')
                  : t('pages.permissions.compareHintPivot')}
                {' '}{t('pages.permissions.compareHintSuffix')}
              </p>
            )}
            {multiSelect && !compareMode && (
              <div className="flex items-center gap-2 pt-2 flex-wrap">
                <Badge variant="secondary" className="font-mono-data">{t('pages.permissions.selectedCount', { count: selectedPerms.size })}</Badge>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => setSelectedPerms(new Set(visiblePerms.map((p) => p.permsid)))}
                >
                  {t('pages.permissions.selectAllShown', { count: visiblePerms.length })}
                </Button>
                {selectedPerms.size > 0 && (
                  <>
                    <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setSelectedPerms(new Set())}>
                      {t('pages.permissions.clear')}
                    </Button>
                    <Button size="sm" className="h-7 text-xs" onClick={() => setShowSetMultiple(true)}>
                      <Check className="h-3.5 w-3.5 mr-1" /> {t('pages.permissions.setValuesEllipsis')}
                    </Button>
                    <Button variant="outline" size="sm" className="h-7 text-xs" onClick={removeMultiPerms}>
                      <Minus className="h-3.5 w-3.5 mr-1" /> {t('pages.permissions.remove')}
                    </Button>
                  </>
                )}
                <span className="text-[11px] text-muted-foreground">
                  {t('pages.permissions.stagedEditHint')}
                </span>
              </div>
            )}
          </CardHeader>
          <CardContent className="p-0">
            <HeightArea settingKey="permissionsHeight" flush>
              {!entityKey && !bulkMode ? (
                <div className="flex items-center justify-center min-h-(--area-height) py-12">
                  <p className="text-sm text-muted-foreground">{t('pages.permissions.selectEntityHint')}</p>
                </div>
              ) : (bulkMode ? compareLoading : loadingPerms) ? (
                <LoadingSpinner className="min-h-(--area-height)" text={t('common.loading')} />
              ) : shownPermsError ? (
                // Not the list: it would show every permission as not set.
                <div className="p-3"><LoadError error={shownPermsError} /></div>
              ) : (
                <div className="px-3 pb-3">
                  {[...categories.entries()].map(([catKey, perms]) => (
                    <div key={catKey} className="mb-1">
                      <button
                        onClick={() => toggleCat(catKey)}
                        className="flex items-center gap-1.5 w-full px-2 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors rounded-sm"
                      >
                        {expandedCats.has(catKey) ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                        {permCategories[catKey] || catKey}
                        <Badge variant="secondary" className="text-[9px] h-4 ml-1">{perms.length}</Badge>
                      </button>
                      {expandedCats.has(catKey) && compareMode ? (
                        <div className="ml-4 border-l border-border/50 pl-2 overflow-x-auto">
                          <table className="w-full text-xs border-collapse">
                            <thead>
                              <tr className="text-[10px] text-muted-foreground uppercase tracking-wider">
                                <th className="text-left px-2 py-1 sticky left-0 bg-card font-normal">{t('pages.permissions.colPermission')}</th>
                                {allCompareCols.map((key) => {
                                  const isFile = isFileTargetCol(key);
                                  const name = isFile ? (fileTargets.find((t) => t.id === key)?.name ?? key) : entityName(key);
                                  return (
                                    <th
                                      key={key}
                                      className="px-2 py-1 text-center font-normal truncate max-w-[120px]"
                                      title={name}
                                    >
                                      <span className="inline-flex items-center gap-1">
                                        {isFile && <FileText className="h-3 w-3 text-muted-foreground shrink-0" />}
                                        {name}
                                        {isFile && (
                                          <button onClick={() => removeFileTarget(key)} title={t('pages.permissions.removeFileTarget')}>
                                            <X className="h-3 w-3 text-muted-foreground hover:text-destructive" />
                                          </button>
                                        )}
                                      </span>
                                    </th>
                                  );
                                })}
                              </tr>
                            </thead>
                            <tbody>
                              {perms.map((perm) => {
                                const isBoolean = perm.permsid.startsWith('b_');
                                const differs = permDiffers(perm.permsid);
                                return (
                                  <tr key={perm.permsid} className={cn('border-t border-border/30 group', differs && 'bg-amber-500/5')}>
                                    <td className="px-2 py-1 sticky left-0 bg-card truncate" title={permTooltip(perm)}>
                                      <span className="inline-flex items-center gap-1">
                                        <span className={cn('text-[11px]', permLabelMode === 'advanced' && 'font-mono-data')}>{permLabel(perm)}</span>
                                        <button
                                          onClick={() => toggleComparePerm(perm.permsid)}
                                          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity"
                                          title={t('pages.permissions.removeFromComparison')}
                                        >
                                          <X className="h-3 w-3 text-muted-foreground hover:text-destructive" />
                                        </button>
                                      </span>
                                    </td>
                                    {allCompareCols.map((key) => {
                                      const isFile = isFileTargetCol(key);
                                      const effective = getCompareEffectiveValue(key, perm.permsid);
                                      const isSet = effective !== null;
                                      const isChanged = !isFile && (compareChanges.get(key)?.has(perm.permsid) ?? false);
                                      const pivotCls = autoRankMode ? autoRankColorClass(key, perm.permsid) : cellColorClass(key, perm.permsid);
                                      const setPivotHere = () => setColorPivot({ colKey: key, permsid: perm.permsid });
                                      return (
                                        <td
                                          key={key}
                                          onClick={isFile ? () => setColorPivot(isSet ? { colKey: key, permsid: perm.permsid } : null) : undefined}
                                          className={cn('px-1 py-1 text-center', isFile && 'cursor-pointer', isChanged && 'bg-primary/5 ring-1 ring-inset ring-primary-text', pivotCls)}
                                        >
                                          {isFile ? (
                                            !effective ? (
                                              <span className="text-muted-foreground">–</span>
                                            ) : isBoolean ? (
                                              <Check className={cn('h-3 w-3 inline', effective.permnegated ? 'text-destructive' : 'text-primary')} />
                                            ) : (
                                              <span className={cn('font-mono-data', effective.permnegated && 'text-destructive')}>
                                                {effective.permvalue}
                                                {effective.permskip ? <sup className="text-amber-800 dark:text-amber-400 ml-0.5">S</sup> : null}
                                              </span>
                                            )
                                          ) : isBoolean ? (
                                            <button
                                              onClick={() => {
                                                setPivotHere();
                                                if (isSet) removeComparePerm(key, perm.permsid);
                                                else setComparePermValue(key, perm.permsid, 1, 0, 0);
                                              }}
                                              className={cn(
                                                'h-5 w-5 rounded-sm border inline-flex items-center justify-center transition-colors',
                                                isSet
                                                  ? 'bg-primary border-primary-text text-primary-foreground'
                                                  : 'border-input hover:border-primary-text',
                                              )}
                                            >
                                              {isSet && <Check className="h-3 w-3" />}
                                            </button>
                                          ) : (
                                            <div className="inline-flex items-center gap-0.5">
                                              <Input
                                                type="number"
                                                className="h-6 w-16 bg-background text-xs text-center font-mono-data px-1"
                                                value={effective?.permvalue ?? ''}
                                                placeholder="—"
                                                onFocus={setPivotHere}
                                                onChange={(e) => {
                                                  const val = Number.parseInt(e.target.value);
                                                  if (!Number.isNaN(val)) {
                                                    setComparePermValue(key, perm.permsid, val, effective?.permnegated || 0, effective?.permskip || 0);
                                                  } else if (e.target.value === '') {
                                                    removeComparePerm(key, perm.permsid);
                                                  }
                                                }}
                                              />
                                              {perm.permsid === 'i_icon_id' && (
                                                <>
                                                  <IconImage iconId={normalizeIconId(effective?.permvalue)} size={18} />
                                                  <button
                                                    onClick={() => { setPivotHere(); setIconPickerFor({ mode: 'compare', colKey: key }); }}
                                                    className="h-4 w-4 rounded-sm border border-input flex items-center justify-center text-muted-foreground hover:text-foreground hover:border-primary-text"
                                                    title={t('pages.permissions.chooseIcon')}
                                                  >
                                                    <ImageIcon className="h-2.5 w-2.5" />
                                                  </button>
                                                </>
                                              )}
                                              {supportsNegateSkip && (
                                                <>
                                                  <button
                                                    onClick={() => {
                                                      setPivotHere();
                                                      if (!isSet) return;
                                                      const newSkip = (effective?.permskip || 0) ? 0 : 1;
                                                      setComparePermValue(key, perm.permsid, effective?.permvalue || 0, effective?.permnegated || 0, newSkip);
                                                    }}
                                                    className={cn(
                                                      'h-4 w-4 rounded-sm border flex items-center justify-center text-[9px]',
                                                      isSet && effective?.permskip
                                                        ? 'bg-amber-500/20 border-amber-500 text-amber-800 dark:text-amber-400'
                                                        : 'border-input text-muted-foreground',
                                                    )}
                                                    title={t('pages.permissions.skip')}
                                                  >S</button>
                                                  <button
                                                    onClick={() => {
                                                      setPivotHere();
                                                      if (!isSet) return;
                                                      const newNeg = (effective?.permnegated || 0) ? 0 : 1;
                                                      setComparePermValue(key, perm.permsid, effective?.permvalue || 0, newNeg, effective?.permskip || 0);
                                                    }}
                                                    className={cn(
                                                      'h-4 w-4 rounded-sm border flex items-center justify-center text-[9px]',
                                                      isSet && effective?.permnegated
                                                        ? 'bg-destructive/20 border-destructive-text text-destructive'
                                                        : 'border-input text-muted-foreground',
                                                    )}
                                                    title={t('pages.permissions.negate')}
                                                  >N</button>
                                                </>
                                              )}
                                            </div>
                                          )}
                                        </td>
                                      );
                                    })}
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      ) : expandedCats.has(catKey) && (
                        <div className="ml-4 border-l border-border/50 pl-2">
                          {/* Header */}
                          <div className="grid grid-cols-12 gap-2 px-2 py-1 text-[10px] text-muted-foreground uppercase tracking-wider">
                            <div className="col-span-5">{t('pages.permissions.colPermission')}</div>
                            <div className="col-span-2 text-center">{t('pages.permissions.colValue')}</div>
                            <div className="col-span-1 text-center">{t('pages.permissions.colSkip')}</div>
                            <div className="col-span-1 text-center">{t('pages.permissions.colNegate')}</div>
                            <div className="col-span-3"></div>
                          </div>
                          {perms.map((perm) => {
                            const effective = getEffectiveValue(perm.permsid);
                            const isSet = effective !== null && effective.action !== 'remove';
                            const isChanged = changes.has(perm.permsid);
                            const isBoolean = perm.permsid.startsWith('b_');
                            // Bulk Apply, row not touched yet, selected entities differ
                            const bulkRow = bulkMode ? bulkSummary.get(perm.permsid) : undefined;
                            const isMixed = !!bulkRow && !bulkRow.common && !isChanged;
                            const mixedTitle = isMixed ? describeMixed(bulkRow!.perEntity) : undefined;

                            return (
                              <div
                                key={perm.permsid}
                                className={cn(
                                  'grid grid-cols-12 gap-2 px-2 py-1 rounded-sm text-xs items-center group',
                                  isChanged && 'bg-primary/5',
                                  isSet || isMixed ? 'text-foreground' : 'text-muted-foreground',
                                )}
                              >
                                <div className="col-span-5 flex items-center gap-2 min-w-0" title={permTooltip(perm)}>
                                  {multiSelect && (
                                    <Checkbox
                                      checked={selectedPerms.has(perm.permsid)}
                                      onCheckedChange={() => togglePermSelect(perm.permsid)}
                                      className="h-3.5 w-3.5 shrink-0"
                                    />
                                  )}
                                  <span className={cn('text-[11px] truncate', permLabelMode === 'advanced' && 'font-mono-data')}>{permLabel(perm)}</span>
                                </div>
                                <div className="col-span-2 flex justify-center">
                                  {isBoolean ? (
                                    <button
                                      onClick={() => {
                                        if (isSet) removePerm(perm.permsid);
                                        else setPermValue(perm.permsid, 1, 0, 0);
                                      }}
                                      title={mixedTitle}
                                      className={cn(
                                        'h-5 w-5 rounded-sm border flex items-center justify-center transition-colors',
                                        isSet
                                          ? 'bg-primary border-primary-text text-primary-foreground'
                                          : isMixed
                                            ? 'bg-primary/15 border-primary-text text-primary'
                                            : 'border-input hover:border-primary-text',
                                      )}
                                    >
                                      {isSet ? <Check className="h-3 w-3" /> : isMixed ? <Minus className="h-3 w-3" /> : null}
                                    </button>
                                  ) : (
                                    <div className="inline-flex items-center gap-1">
                                      {/* A staged removal carries permvalue 0 - show it as unset, not as a value of 0 */}
                                      <Input
                                        type="number"
                                        className="h-6 w-20 bg-background text-xs text-center font-mono-data px-1"
                                        value={isSet ? effective.permvalue : ''}
                                        placeholder={isMixed ? t('pages.permissions.mixed') : '—'}
                                        title={mixedTitle}
                                        onChange={(e) => {
                                          const val = Number.parseInt(e.target.value);
                                          if (!Number.isNaN(val)) {
                                            setPermValue(perm.permsid, val, effective?.permnegated || 0, effective?.permskip || 0);
                                          } else if (e.target.value === '') {
                                            clearPermValue(perm.permsid);
                                          }
                                        }}
                                      />
                                      {perm.permsid === 'i_icon_id' && (
                                        <>
                                          <IconImage iconId={normalizeIconId(effective?.permvalue)} size={18} />
                                          <button
                                            onClick={() => setIconPickerFor({ mode: 'single' })}
                                            className="h-4 w-4 rounded-sm border border-input flex items-center justify-center text-muted-foreground hover:text-foreground hover:border-primary-text"
                                            title={t('pages.permissions.chooseIcon')}
                                          >
                                            <ImageIcon className="h-2.5 w-2.5" />
                                          </button>
                                        </>
                                      )}
                                    </div>
                                  )}
                                </div>
                                <div className="col-span-1 flex justify-center">
                                  {!isBoolean && supportsNegateSkip && (
                                    <button
                                      onClick={() => {
                                        if (!isSet) return;
                                        const newSkip = (effective?.permskip || 0) ? 0 : 1;
                                        setPermValue(perm.permsid, effective?.permvalue || 0, effective?.permnegated || 0, newSkip);
                                      }}
                                      className={cn(
                                        'h-4 w-4 rounded-sm border flex items-center justify-center text-[9px] transition-colors',
                                        isSet && effective?.permskip
                                          ? 'bg-amber-500/20 border-amber-500 text-amber-800 dark:text-amber-400'
                                          : 'border-input',
                                      )}
                                      title={t('pages.permissions.skip')}
                                    >
                                      {isSet && effective?.permskip ? 'S' : ''}
                                    </button>
                                  )}
                                </div>
                                <div className="col-span-1 flex justify-center">
                                  {!isBoolean && supportsNegateSkip && (
                                    <button
                                      onClick={() => {
                                        if (!isSet) return;
                                        const newNeg = (effective?.permnegated || 0) ? 0 : 1;
                                        setPermValue(perm.permsid, effective?.permvalue || 0, newNeg, effective?.permskip || 0);
                                      }}
                                      className={cn(
                                        'h-4 w-4 rounded-sm border flex items-center justify-center text-[9px] transition-colors',
                                        isSet && effective?.permnegated
                                          ? 'bg-destructive/20 border-destructive-text text-destructive'
                                          : 'border-input',
                                      )}
                                      title={t('pages.permissions.negate')}
                                    >
                                      {isSet && effective?.permnegated ? 'N' : ''}
                                    </button>
                                  )}
                                </div>
                                <div className="col-span-3 flex items-center justify-end gap-1">
                                  {(isSet || isMixed) && (
                                    <button
                                      onClick={() => removePerm(perm.permsid)}
                                      className="p-0.5 rounded-sm opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition"
                                      title={t('pages.permissions.removePermission')}
                                    >
                                      <Minus className="h-3 w-3" />
                                    </button>
                                  )}
                                  {isChanged && (
                                    <span className="text-[9px] text-primary font-mono-data">{t('pages.permissions.modified')}</span>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ))}
                  {categories.size === 0 && (
                    <div className="flex items-center justify-center min-h-[calc(var(--area-height)-0.75rem)] py-12">
                      <p className="text-sm text-muted-foreground">
                        {compareMode
                          ? showDifferingOnly
                            ? t('pages.permissions.noPermissionsDiffer')
                            : showModifiedOnly
                              ? t('pages.permissions.noPermissionsSetAny')
                              : t('pages.permissions.noPermissionsMatchSearch')
                          : showModifiedOnly
                            ? t(bulkMode ? 'pages.permissions.noPermissionsSetAny' : 'pages.permissions.noPermissionsSetEntity')
                            : t('pages.permissions.noPermissionsMatchSearch')}
                      </p>
                    </div>
                  )}
                </div>
              )}
            </HeightArea>
          </CardContent>
        </Card>
      </div>
      )}

      <Dialog open={showAddPerm} onOpenChange={setShowAddPerm}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader><DialogTitle>{t('pages.permissions.addRemovePerm')}</DialogTitle></DialogHeader>
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              value={addPermSearch}
              onChange={(e) => setAddPermSearch(e.target.value)}
              placeholder={t('pages.permissions.searchPermissionsPlaceholder')}
              className="pl-8 h-9"
              autoFocus
            />
          </div>
          <Tabs value={addPermCat} onValueChange={setAddPermCat}>
            <TabsList className="h-auto flex-wrap justify-start gap-1 bg-transparent p-0">
              <TabsTrigger value="all" className="text-xs data-[state=active]:bg-muted">{t('pages.permissions.all')}</TabsTrigger>
              {addPermCatKeys.map((cat) => (
                <TabsTrigger key={cat} value={cat} className="text-xs data-[state=active]:bg-muted">
                  {permCategories[cat] || cat}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <div className="flex items-center justify-between px-0.5">
            <label className="flex items-center gap-2 text-xs cursor-pointer select-none">
              <Checkbox checked={allVisibleSelected} onCheckedChange={toggleSelectAllVisible} />
              {t('pages.permissions.selectAllCount', { count: addPermVisible.length })}
            </label>
            <span className="text-[11px] text-muted-foreground font-mono-data">{t('pages.permissions.shownInComparison', { count: comparePermIds?.size ?? 0 })}</span>
          </div>
          <ScrollArea className="h-[340px]">
            <div className="space-y-0.5 pr-2">
              {addPermVisible.map((p) => {
                const added = comparePermIds?.has(p.permsid) ?? false;
                return (
                  <label
                    key={p.permsid}
                    className={cn(
                      'flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs cursor-pointer transition-colors',
                      added ? 'bg-primary/10 text-primary shadow-[inset_2px_0_0_var(--color-primary-text)]' : 'hover:bg-muted/50',
                    )}
                    title={permTooltip(p)}
                  >
                    <Checkbox checked={added} onCheckedChange={() => toggleComparePerm(p.permsid)} />
                    <span className={cn('truncate', permLabelMode === 'advanced' && 'font-mono-data')}>{permLabel(p)}</span>
                  </label>
                );
              })}
              {addPermVisible.length === 0 && (
                <p className="text-xs text-muted-foreground text-center py-4">{t('pages.permissions.noPermissionsMatchSearch')}</p>
              )}
            </div>
          </ScrollArea>
          <DialogFooter>
            <Button onClick={() => setShowAddPerm(false)}>{t('pages.permissions.done')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Set Multiple Permissions */}
      <Dialog open={showSetMultiple} onOpenChange={setShowSetMultiple}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t('pages.permissions.setCountPermissions', { count: selectedPerms.size })}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <p className="text-xs text-muted-foreground">
              {t('pages.permissions.setMultipleExplanation')}
            </p>
            {selectedBoolCount > 0 && (
              <div className="flex items-center justify-between rounded-md border border-border/50 p-3">
                <div>
                  <p className="text-sm font-medium">{t('pages.permissions.booleanCount', { count: selectedBoolCount })}</p>
                  <p className="text-[11px] text-muted-foreground">{t('pages.permissions.booleanPermsHint')}</p>
                </div>
                <div className="flex items-center gap-2">
                  <Switch id="multi-bool" checked={multiBoolOn} onCheckedChange={setMultiBoolOn} />
                  <Label htmlFor="multi-bool" className="text-xs cursor-pointer w-8">{multiBoolOn ? t('common.on') : t('common.off')}</Label>
                </div>
              </div>
            )}
            {selectedIntCount > 0 && (
              <div className="space-y-2 rounded-md border border-border/50 p-3">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium">{t('pages.permissions.integerCount', { count: selectedIntCount })}</p>
                    <p className="text-[11px] text-muted-foreground">{t('pages.permissions.integerPermsHint')}</p>
                  </div>
                  <Input
                    type="number"
                    className="h-8 w-24 text-xs text-center font-mono-data"
                    placeholder={t('pages.permissions.valuePlaceholder')}
                    value={multiIntValue}
                    onChange={(e) => setMultiIntValue(e.target.value)}
                  />
                </div>
                {supportsNegateSkip && (
                  <div className="flex items-center gap-4 pt-1">
                    <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                      <Checkbox checked={multiSkip} onCheckedChange={(v) => setMultiSkip(!!v)} /> {t('pages.permissions.skip')}
                    </label>
                    <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                      <Checkbox checked={multiNegate} onCheckedChange={(v) => setMultiNegate(!!v)} /> {t('pages.permissions.negate')}
                    </label>
                  </div>
                )}
                {!multiIntValue && (
                  <p className="text-[11px] text-amber-800 dark:text-amber-500">{t('pages.permissions.leaveEmptySkipInt')}</p>
                )}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowSetMultiple(false)}>{t('pages.permissions.cancel')}</Button>
            <Button onClick={applyMultiValues} disabled={selectedBoolCount === 0 && !multiIntValue}>
              {t('pages.permissions.applyToCount', { count: selectedBoolCount + (multiIntValue ? selectedIntCount : 0) })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Import Permission File */}
      <Dialog open={!!importGroups} onOpenChange={(o) => { if (!o) setImportGroups(null); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('pages.permissions.importPermissionFile')}</DialogTitle>
          </DialogHeader>
          {importGroups && (
            <div className="space-y-4">
              {importGroups.length > 1 && (
                <div className="space-y-1.5">
                  <Label className="text-xs">{t('pages.permissions.groupInFile')}</Label>
                  <Select value={String(importGroupIdx)} onValueChange={(v) => setImportGroupIdx(Number(v))}>
                    <SelectTrigger className="h-9 text-xs"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {importGroups.map((g, i) => (
                        <SelectItem key={i} value={String(i)} className="text-xs">
                          {t('pages.permissions.groupPermissionsCount', { name: g.name, count: g.permissions.length })}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              <div className="rounded-md border border-border/50 p-3 text-xs space-y-1">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">{t('pages.permissions.source')}</span>
                  <span className="font-mono-data">{importGroups[importGroupIdx].name}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">{t('pages.permissions.permissionsInFile')}</span>
                  <span className="font-mono-data">{importGroups[importGroupIdx].permissions.length}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">{t('pages.permissions.target')}</span>
                  <span className="font-mono-data">
                    {t('pages.permissions.targetCount', { count: selectedIds.size, layer: layers.find((l) => l.key === layer)?.label })}
                  </span>
                </div>
              </div>

              <div className="space-y-2">
                <Label className="text-xs">{t('pages.permissions.mode')}</Label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    onClick={() => setImportMode('merge')}
                    className={cn(
                      'rounded-md border p-2.5 text-left transition-colors',
                      importMode === 'merge' ? 'border-primary-text bg-primary/5' : 'border-border/50 hover:border-border',
                    )}
                  >
                    <p className="text-xs font-medium">{t('pages.permissions.merge')}</p>
                    <p className="text-[11px] text-muted-foreground">{t('pages.permissions.mergeDescription')}</p>
                  </button>
                  <button
                    onClick={() => setImportMode('replace')}
                    className={cn(
                      'rounded-md border p-2.5 text-left transition-colors',
                      importMode === 'replace' ? 'border-destructive-text bg-destructive/5' : 'border-border/50 hover:border-border',
                    )}
                  >
                    <p className="text-xs font-medium">{t('pages.permissions.replace')}</p>
                    <p className="text-[11px] text-muted-foreground">{t('pages.permissions.replaceDescription')}</p>
                  </button>
                </div>
              </div>

              {importMode === 'replace' && (
                <div className="flex gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-2.5">
                  <AlertTriangle className="h-4 w-4 text-destructive shrink-0 mt-0.5" />
                  <p className="text-[11px] text-muted-foreground">
                    {t('pages.permissions.replaceWarningPrefix')} {selectedIds.size === 1 ? t('pages.permissions.replaceWarningTargetHas') : t('pages.permissions.replaceWarningTargetsHave')} {t('pages.permissions.replaceWarningSuffix')}
                  </p>
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setImportGroups(null)}>{t('pages.permissions.cancel')}</Button>
            <Button
              variant={importMode === 'replace' ? 'destructive' : 'default'}
              onClick={() => importMutation.mutate()}
              disabled={importMutation.isPending || selectedIds.size === 0}
            >
              {importMutation.isPending ? t('pages.permissions.importing') : importMode === 'replace' ? t('pages.permissions.replace') : t('pages.permissions.merge')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <IconPickerDialog
        open={!!iconPickerFor}
        onOpenChange={(open) => { if (!open) setIconPickerFor(null); }}
        currentIconId={normalizeIconId(
          iconPickerFor?.mode === 'compare'
            ? getCompareEffectiveValue(iconPickerFor.colKey, 'i_icon_id')?.permvalue
            : getEffectiveValue('i_icon_id')?.permvalue,
        )}
        onSelect={(iconId) => {
          if (!iconPickerFor) return;
          if (iconPickerFor.mode === 'compare') {
            const effective = getCompareEffectiveValue(iconPickerFor.colKey, 'i_icon_id');
            setComparePermValue(iconPickerFor.colKey, 'i_icon_id', iconId, effective?.permnegated || 0, effective?.permskip || 0);
          } else {
            const effective = getEffectiveValue('i_icon_id');
            setPermValue('i_icon_id', iconId, effective?.permnegated || 0, effective?.permskip || 0);
          }
        }}
      />
    </div>
  );
}
