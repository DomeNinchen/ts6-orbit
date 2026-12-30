import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useAllServers, useServers, useVirtualServers } from '@/hooks/use-servers';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { useServerStore } from '@/stores/server.store';
import { canShowAllServers } from '@/lib/server-scope';
import { Server } from 'lucide-react';

const ALL = 'all';

/** Why the selector is empty. Without a selection every page only says that no server is selected; in the header a long reason would not fit. */
export function ServerListError() {
  const selectedSid = useServerStore((s) => s.selectedSid);
  const all = useAllServers();
  const { data: servers, error: serversError } = useServers();
  const { data: virtualServers, error: virtualServersError } = useVirtualServers();
  const error = (!servers && serversError) || (!all && !selectedSid && !virtualServers && virtualServersError);
  return error ? <div className="mb-4"><LoadError error={error} /></div> : null;
}

export function ServerSelector() {
  const { t } = useTranslation();
  const { selectedConfigId, selectedSid, setServer, setSid, setAllServers } = useServerStore();
  const { pathname, search } = useLocation();
  const offersAll = canShowAllServers(pathname, search);
  const all = useAllServers();
  const { data: servers } = useServers();
  const { data: virtualServers } = useVirtualServers();

  // Auto-select first server if none is selected, or the remembered one was deleted
  useEffect(() => {
    if (Array.isArray(servers) && servers.length > 0 && !servers.some((s: any) => s.id === selectedConfigId)) {
      setServer(servers[0].id);
    }
  }, [servers, selectedConfigId, setServer]);

  // Auto-select first virtual server - every other page requires a real
  // selection to function at all, so this always wins even right after an
  // explicit deselect (see VirtualServers.tsx's Select/Deselect toggle).
  // The list only holds the virtual servers this account may use, so a remembered one that is not
  // in it any more (access narrowed to other virtual servers) is replaced the same way.
  useEffect(() => {
    if (!selectedConfigId || !Array.isArray(virtualServers) || virtualServers.length === 0) return;
    if (!selectedSid || !virtualServers.some((v: any) => Number(v.virtualserver_id) === Number(selectedSid))) {
      setSid(virtualServers[0].virtualserver_id);
    }
  }, [virtualServers, selectedConfigId, selectedSid, setSid]);

  const choose = (value: string) => {
    // On a page without "All servers" the choice stays remembered for the pages that have it.
    if (offersAll) setAllServers(value === ALL);
    // Going back from all servers to the same connection keeps its virtual server.
    if (value !== ALL && Number(value) !== selectedConfigId) setServer(Number(value));
  };

  return (
    <div className="flex min-w-0 items-center gap-1 sm:gap-2">
      <Server className="hidden h-4 w-4 shrink-0 text-muted-foreground sm:block lounge:text-sidebar-foreground/70" />
      <Select
        value={all ? ALL : selectedConfigId?.toString() || ''}
        onValueChange={choose}
      >
        <SelectTrigger aria-label={t('components.serverSelector.selectServer')} className="w-[180px] min-w-0 h-8 max-sm:px-2 text-xs lounge:border-sidebar-foreground lounge:bg-sidebar-accent lounge:text-sm lounge:text-sidebar-foreground">
          <SelectValue placeholder={t('components.serverSelector.selectServer')} />
        </SelectTrigger>
        <SelectContent>
          {offersAll && <SelectItem value={ALL}>{t('components.serverSelector.allServers')}</SelectItem>}
          {servers?.map((s: any) => (
            <SelectItem key={s.id} value={s.id.toString()}>
              {s.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {!all && virtualServers && virtualServers.length > 1 && (
        <>
          <span className="text-muted-foreground text-xs lounge:text-sidebar-foreground/50">/</span>
          <Select
            value={selectedSid?.toString() || ''}
            onValueChange={(v) => setSid(Number.parseInt(v))}
          >
            <SelectTrigger aria-label={t('components.serverSelector.selectVirtualServer')} className="w-[160px] min-w-0 h-8 max-sm:px-2 text-xs lounge:border-sidebar-foreground lounge:bg-sidebar-accent lounge:text-sm lounge:text-sidebar-foreground">
              <SelectValue placeholder={t('components.serverSelector.selectVirtualServer')} />
            </SelectTrigger>
            <SelectContent>
              {virtualServers.map((vs: any) => (
                <SelectItem key={vs.virtualserver_id} value={vs.virtualserver_id.toString()}>
                  {vs.virtualserver_name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </>
      )}
    </div>
  );
}
