import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { Download, Eye, Plus, Rocket } from 'lucide-react';
import type { LibraryTemplate } from '@/api/bots.api';
import { packagesApi } from '@/api/library.api';
import { PACKAGES } from '@/hooks/use-packages';
import { useSelectedServer, useServers, useVirtualServers } from '@/hooks/use-servers';
import { useServerStore } from '@/stores/server.store';
import { Button } from '@/components/ui/button';
import { serverLabel, type OtherServer } from '@/components/snapshot/SnapshotSource';
import { EditPackage } from '@/components/templates/EditPackage';
import { LibraryList } from '@/components/templates/LibraryList';
import { NewPackage } from '@/components/templates/NewPackage';
import { downloadJson } from '@/lib/download-json';
import { errorReason } from '@/lib/ts-errors';

/** The packages of the library (#714). */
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
              <Button variant="outline" size="sm" className="h-7 text-xs" asChild>
                <Link to={`/templates?tab=deploy&package=${e.id}`}><Rocket className="h-3.5 w-3.5 mr-1" /> {t('components.flowLibrary.deploy')}</Link>
              </Button>
              <Button variant="ghost" size="icon" className="h-7 w-7" title={t('common.download')} aria-label={t('common.download')} onClick={() => download(e)}><Download className="h-3.5 w-3.5" /></Button>
            </>
          )} />
      </div>
      {creating && <NewPackage server={server} noServer={t(hasWebQuery ? 'pages.serverStats.selectServerFirst' : 'pages.settings.connections.noWebQueryHint')} onClose={() => setCreating(false)} />}
      {editing && <EditPackage entry={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}
