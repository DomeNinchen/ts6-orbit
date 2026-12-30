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
import { LibraryList } from '@/components/templates/LibraryList';
import { ObjectView } from '@/components/templates/ObjectView';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { visibleTemplateTabs } from '@/lib/template-tabs';

const LABELS = { serverGroup: 'serverGroups', channelGroup: 'channelGroups', channel: 'channels', musicBot: 'musicBots', flow: 'botFlows' } as const;

/** The template library of the whole instance (#714): everything saved for use on another server, by kind. */
export default function Templates() {
  const { t } = useTranslation();
  const can = useAuthStore((s) => s.can);
  const [params, setParams] = useSearchParams();
  const tabs = visibleTemplateTabs(can);
  if (tabs.length === 0) return <Navigate to="/dashboard" replace />;
  const tab = tabs.find((k) => k === params.get('tab')) ?? tabs[0];
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold">{t('nav.items.templates')}</h1>
        <p className="mt-0.5 max-w-3xl text-sm text-muted-foreground">{t('pages.templates.description')}</p>
      </div>
      <Tabs value={tab} onValueChange={(v) => setParams({ tab: v }, { replace: true })}>
        <TabsList className="h-auto flex-wrap justify-start">{tabs.map((k) => <TabsTrigger key={k} value={k}>{t(`nav.items.${LABELS[k]}`)}</TabsTrigger>)}</TabsList>
        <TabsContent value={tab} className="mt-4 max-w-3xl">
          {tab === 'flow' && <FlowLibraryTab />}
          {tab === 'musicBot' && <MusicTemplateList />}
          {tab !== 'flow' && tab !== 'musicBot' && <ObjectList key={tab} kind={tab} />}
        </TabsContent>
      </Tabs>
    </div>
  );
}

function ObjectList({ kind }: { kind: SnapshotObjectKind }) {
  const { t } = useTranslation();
  const [viewing, setViewing] = useState<LibraryTemplate | null>(null);
  return (
    <>
      <LibraryList queryKey={['object-library', kind]} list={() => objectLibraryApi.list(kind)} remove={(id) => objectLibraryApi.delete(kind, id)}
        empty={t(`pages.templates.empty.${kind}`)} confirmDelete={(name) => t('pages.templates.confirmDelete', { name })}
        actions={(e) => (
          <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setViewing(e)}>
            <Eye className="h-3.5 w-3.5 mr-1" /> {t('pages.templates.view')}
          </Button>
        )} />
      {viewing && <ObjectView kind={kind} entry={viewing} onClose={() => setViewing(null)} />}
    </>
  );
}
