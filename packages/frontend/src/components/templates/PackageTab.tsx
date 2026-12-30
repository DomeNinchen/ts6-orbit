import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Download, Eye, LayoutTemplate, Plus } from 'lucide-react';
import type { LibraryTemplate } from '@/api/bots.api';
import { packagesApi } from '@/api/library.api';
import { PACKAGES } from '@/hooks/use-packages';
import { useSelectedServer, useServers, useVirtualServers } from '@/hooks/use-servers';
import { useServerStore } from '@/stores/server.store';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/shared/EmptyState';
import { serverLabel, type OtherServer } from '@/components/snapshot/SnapshotSource';
import { Section } from '@/components/snapshot/TransferParts';
import { ApplyTemplate } from '@/components/templates/ApplyTemplate';
import { EditPackage } from '@/components/templates/EditPackage';
import { LibraryList } from '@/components/templates/LibraryList';
import { NewPackage } from '@/components/templates/NewPackage';
import { downloadJson } from '@/lib/download-json';
import { errorReason } from '@/lib/ts-errors';

/** The packages of the library (#714), and putting one or a template file onto the selected virtual server. */
export function PackageTab() {
  const { t } = useTranslation();
  const { selectedConfigId, selectedSid } = useServerStore();
  const { hasWebQuery } = useSelectedServer();
  const { data: servers } = useServers();
  const { data: virtualServers } = useVirtualServers();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<LibraryTemplate | null>(null);
  const server: OtherServer | null = selectedConfigId && selectedSid && hasWebQuery
    ? { configId: selectedConfigId, sid: Number(selectedSid), label: serverLabel(servers, virtualServers, selectedConfigId, Number(selectedSid)) } : null;
  const noServer = hasWebQuery
    ? { title: t('pages.noServerSelected'), description: t('pages.serverStats.selectServerFirst') }
    : { title: t('pages.musicBots.permissionsTab.noWebQueryTitle'), description: t('pages.settings.connections.noWebQueryHint') };
  const download = (e: LibraryTemplate) => packagesApi.get(e.id).then(
    ({ name, file }) => downloadJson(JSON.stringify(JSON.parse(file), null, 2), `${name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'server'}.ts6template.json`),
    (err) => toast.error(t('components.flowLibrary.loadFailed'), { description: errorReason(err, t) }),
  );

  return (
    <div className="space-y-5">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-48 flex-1 text-xs text-muted-foreground">{t('pages.templates.packages.hint')}</p>
          <Button variant="outline" size="sm" onClick={() => setCreating(true)} data-testid="new-package"><Plus className="h-4 w-4 mr-1" /> {t('pages.templates.packages.new')}</Button>
        </div>
        <LibraryList queryKey={PACKAGES} list={packagesApi.list} remove={packagesApi.delete} empty={t('pages.templates.packages.empty')}
          confirmDelete={(name) => t('pages.templates.packages.confirmDelete', { name })}
          actions={(e) => (
            <>
              <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setEditing(e)}><Eye className="h-3.5 w-3.5 mr-1" /> {t('pages.templates.packages.open')}</Button>
              <Button variant="ghost" size="icon" className="h-7 w-7" title={t('common.download')} aria-label={t('common.download')} onClick={() => download(e)}><Download className="h-3.5 w-3.5" /></Button>
            </>
          )} />
      </div>
      {/* Another virtual server in the selector starts over. */}
      {server ? <ApplyTemplate key={`${server.configId}:${server.sid}`} server={server} />
        : <Section title={t('pages.serverTemplates.apply.title')}><EmptyState icon={LayoutTemplate} {...noServer} className="py-6" /></Section>}
      {creating && <NewPackage server={server} noServer={noServer.description} onClose={() => setCreating(false)} />}
      {editing && <EditPackage entry={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}
