import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import { FolderOpen, Gavel, Search } from 'lucide-react';
import type { CaseQuery } from '@/api/moderation.api';
import { useModerationCases } from '@/hooks/use-moderation';
import { useAuthStore } from '@/stores/auth.store';
import { useServerStore } from '@/stores/server.store';
import { CaseView } from '@/components/moderation/CaseView';
import { FileView } from '@/components/moderation/FileView';
import { ModerationSettingsTab } from '@/components/moderation/ModerationSettings';
import { OpenFileDialog } from '@/components/moderation/dialogs';
import { CaseList } from '@/components/moderation/parts';
import { EmptyState } from '@/components/shared/EmptyState';
import { LoadError, PageLoader } from '@/components/shared/LoadingSpinner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

interface Filters { status: 'open' | 'done' | 'all'; assignee: 'any' | 'me' | 'none'; q: string }
const DEFAULT_FILTERS: Filters = { status: 'open', assignee: 'any', q: '' };

/** Cases and client files (#703). What is open stands in the address: ?case=, ?uid= (a client's file) or ?tab=settings. */
export default function Moderation() {
  const { t } = useTranslation();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const isAdmin = useAuthStore((st) => st.isAdmin());
  const [params, setParams] = useSearchParams();
  // Kept here, so that the list looks the same after a look into a case.
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const caseId = Number(params.get('case'));
  const uid = params.get('uid');

  // A case belongs to one virtual server; a client's file exists on each.
  const server = `${c}/${s}`;
  const shown = useRef(server);
  useEffect(() => {
    if (shown.current === server) return;
    shown.current = server;
    if (params.has('case')) setParams({}, { replace: true });
  }, [server, params, setParams]);

  if (!c || !s) return <EmptyState icon={Gavel} title={t('pages.noServerSelected')} />;
  // The keys start each case and file fresh: a half-written note belongs to the one it was written for.
  if (Number.isInteger(caseId) && caseId > 0) return <CaseView key={`${server}/${caseId}`} id={caseId} />;
  if (uid) return <FileView key={`${server}/${uid}`} uid={uid} />;
  const list = <CaseOverview filters={filters} onFilters={setFilters} />;
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold">{t('nav.items.moderation')}</h1>
        <p className="mt-1 text-xs text-muted-foreground">{t('pages.moderation.subtitle')}</p>
      </div>
      {isAdmin ? (
        <Tabs value={params.get('tab') === 'settings' ? 'settings' : 'cases'} onValueChange={(v) => setParams(v === 'settings' ? { tab: v } : {}, { replace: true })}>
          <TabsList>
            <TabsTrigger value="cases">{t('pages.moderation.cases')}</TabsTrigger>
            <TabsTrigger value="settings">{t('common.settings')}</TabsTrigger>
          </TabsList>
          <TabsContent value="cases" className="mt-4">{list}</TabsContent>
          <TabsContent value="settings" className="mt-4"><ModerationSettingsTab key={server} /></TabsContent>
        </Tabs>
      ) : list}
    </div>
  );
}

function CaseOverview({ filters, onFilters }: { filters: Filters; onFilters: (f: Filters) => void }) {
  const { t } = useTranslation();
  const [search, setSearch] = useState(filters.q);
  const [picking, setPicking] = useState(false);
  // The search box types freely; the list is asked once typing has paused.
  useEffect(() => {
    if (search === filters.q) return;
    const timer = setTimeout(() => onFilters({ ...filters, q: search }), 300);
    return () => clearTimeout(timer);
  }, [search, filters, onFilters]);
  const query: CaseQuery = {
    status: filters.status === 'all' ? undefined : filters.status,
    assignee: filters.assignee === 'any' ? undefined : filters.assignee,
    q: filters.q || undefined,
  };
  const { data, error, isLoading } = useModerationCases(query);
  const filtered = filters.q !== '' || filters.assignee !== 'any' || filters.status !== 'open';
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-auto">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" aria-hidden />
          <Input className="h-9 w-full pl-8 sm:w-80" placeholder={t('pages.moderation.search')} aria-label={t('pages.moderation.search')} value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <Select value={filters.status} onValueChange={(v) => onFilters({ ...filters, status: v as Filters['status'] })}>
          <SelectTrigger className="h-9 w-[150px]" aria-label={t('common.status')}><SelectValue /></SelectTrigger>
          <SelectContent>{(['open', 'done', 'all'] as const).map((v) => <SelectItem key={v} value={v}>{t(`pages.moderation.filters.${v}`)}</SelectItem>)}</SelectContent>
        </Select>
        <Select value={filters.assignee} onValueChange={(v) => onFilters({ ...filters, assignee: v as Filters['assignee'] })}>
          <SelectTrigger className="h-9 w-[190px]" aria-label={t('pages.moderation.assignee')}><SelectValue /></SelectTrigger>
          <SelectContent>{(['any', 'me', 'none'] as const).map((v) => <SelectItem key={v} value={v}>{t(`pages.moderation.filters.${v}`)}</SelectItem>)}</SelectContent>
        </Select>
        <Button size="sm" className="sm:ml-auto" onClick={() => setPicking(true)}><FolderOpen className="mr-1.5 h-4 w-4" aria-hidden />{t('pages.moderation.openFile')}</Button>
      </div>
      {data?.complaintsError && <p role="status" className="break-words rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">{t('pages.moderation.complaintsError', { reason: data.complaintsError })}</p>}
      {isLoading ? <PageLoader /> : !data ? <LoadError error={error} /> : data.items.length === 0 ? (
        <EmptyState icon={Gavel} title={t(filtered ? 'pages.moderation.noMatch' : 'pages.moderation.noOpenCases')} description={t('pages.moderation.emptyHint')} />
      ) : (
        <Card>
          <CardContent className="py-2 text-sm lounge:pt-2">
            <CaseList cases={data.items} withClient />
            {data.total > data.items.length && <p className="py-2 text-xs text-muted-foreground">{t('pages.moderation.cut', { shown: data.items.length, total: data.total })}</p>}
          </CardContent>
        </Card>
      )}
      {picking && <OpenFileDialog onClose={() => setPicking(false)} />}
    </div>
  );
}
