import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate, useSearchParams } from 'react-router';
import { Eye } from 'lucide-react';
import type { SnapshotObjectKind } from '@ts6/common';
import type { LibraryTemplate } from '@/api/bots.api';
import { objectLibraryApi } from '@/api/library.api';
import { useAuthStore } from '@/stores/auth.store';
import { FlowLibraryTab } from '@/components/bots/FlowLibrary';
import { MusicTemplateList } from '@/components/bots/MusicBotTemplates';
import { AddToPackage } from '@/components/templates/AddToPackage';
import { CleanupTab } from '@/components/templates/CleanupTab';
import { DeployTab } from '@/components/templates/DeployTab';
import { LibraryList, type BulkActions } from '@/components/templates/LibraryList';
import { ObjectView } from '@/components/templates/ObjectView';
import { PackageTab } from '@/components/templates/PackageTab';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { TEMPLATE_LABELS, visibleTemplateTabs } from '@/lib/template-tabs';

/** The template library of the whole instance (#714): everything saved for use on another server, by kind. */
export default function Templates() {
  const { t } = useTranslation();
  const can = useAuthStore((s) => s.can);
  const isAdmin = useAuthStore((s) => s.isAdmin());
  const [params, setParams] = useSearchParams();
  const tabs = visibleTemplateTabs(can, isAdmin);
  if (tabs.length === 0) return <Navigate to="/dashboard" replace />;
  const tab = tabs.find((k) => k === params.get('tab')) ?? tabs[0];
  const bulk: BulkActions | undefined = isAdmin ? (chosen, clear) => <AddToPackage entries={chosen} onAdded={clear} /> : undefined;
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold">{t('nav.items.templates')}</h1>
        <p className="mt-0.5 max-w-3xl text-sm text-muted-foreground">{t('pages.templates.description')}</p>
      </div>
      <Tabs value={tab} onValueChange={(v) => setParams({ tab: v }, { replace: true })}>
        <TabsList className="h-auto flex-wrap justify-start">{tabs.map((k) => <TabsTrigger key={k} value={k}>{t(TEMPLATE_LABELS[k])}</TabsTrigger>)}</TabsList>
        <TabsContent value={tab} className="mt-4 max-w-3xl">
          {tab === 'flow' && <FlowLibraryTab bulk={bulk} />}
          {tab === 'musicBot' && <MusicTemplateList bulk={bulk} />}
          {tab === 'package' && <PackageTab />}
          {tab === 'deploy' && <DeployTab />}
          {tab === 'cleanup' && <CleanupTab />}
          {(tab === 'serverGroup' || tab === 'channelGroup' || tab === 'channel') && <ObjectList key={tab} kind={tab} bulk={bulk} />}
        </TabsContent>
      </Tabs>
    </div>
  );
}

function ObjectList({ kind, bulk }: { kind: SnapshotObjectKind; bulk?: BulkActions }) {
  const { t } = useTranslation();
  const [viewing, setViewing] = useState<LibraryTemplate | null>(null);
  return (
    <>
      <LibraryList queryKey={['object-library', kind]} list={() => objectLibraryApi.list(kind)} remove={(id) => objectLibraryApi.delete(kind, id)}
        empty={t(`pages.templates.empty.${kind}`)} confirmDelete={(name) => t('pages.templates.confirmDelete', { name })} bulk={bulk}
        actions={(e) => (
          <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setViewing(e)}>
            <Eye className="h-3.5 w-3.5 mr-1" /> {t('pages.templates.view')}
          </Button>
        )} />
      {viewing && <ObjectView kind={kind} entry={viewing} onClose={() => setViewing(null)} />}
    </>
  );
}
