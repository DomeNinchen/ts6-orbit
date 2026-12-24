import { useEffect, useId } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { serversApi } from '@/api/servers.api';
import { serverCapabilities, useServers } from '@/hooks/use-servers';
import { LoadError } from '@/components/shared/LoadingSpinner';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

interface ServerPickerProps {
  configId: number;
  sid: number;
  onChange: (configId: number, sid: number) => void;
}

/** Picks the connection and the virtual server something is created on. */
export function ServerPicker({ configId, sid, onChange }: ServerPickerProps) {
  const { t } = useTranslation();
  const id = useId();
  const { data: servers, error: serversError } = useServers();
  // The current one is always listed, even without WebQuery.
  const connections = (Array.isArray(servers) ? servers : []).filter((s: any) => s.id === configId || serverCapabilities(s).hasWebQuery);
  const { hasWebQuery } = serverCapabilities(connections.find((s: any) => s.id === configId));
  const { data, error } = useQuery({ queryKey: ['virtual-servers', configId], queryFn: () => serversApi.listVirtual(configId), enabled: hasWebQuery });
  const virtualServers: { id: number; name: string }[] = (Array.isArray(data) ? data : [])
    .map((v: any) => ({ id: Number(v.virtualserver_id), name: String(v.virtualserver_name ?? '') }))
    .filter((v) => Number.isInteger(v.id) && v.id > 0);

  // A newly picked connection starts at virtual server 1, which it may not have.
  const first = virtualServers[0]?.id;
  const missing = first !== undefined && !virtualServers.some((v) => v.id === sid);
  useEffect(() => {
    if (missing) onChange(configId, first);
  }, [missing, first, configId, onChange]);

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div>
        <Label htmlFor={`${id}-config`} className="text-xs">{t('components.flowTemplates.duplicate.connection')}</Label>
        <Select value={String(configId)} onValueChange={(v) => onChange(Number(v), 1)}>
          <SelectTrigger id={`${id}-config`}><SelectValue /></SelectTrigger>
          <SelectContent>{serversError && !servers && <LoadError error={serversError} />}{connections.map((s: any) => <SelectItem key={s.id} value={String(s.id)}>{s.name}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      <div>
        <Label htmlFor={`${id}-sid`} className="text-xs">{t('components.flowTemplates.duplicate.virtualServer')}</Label>
        <Select value={String(sid)} onValueChange={(v) => onChange(configId, Number(v))}>
          <SelectTrigger id={`${id}-sid`}><SelectValue /></SelectTrigger>
          <SelectContent>
            {error && !data && <LoadError error={error} />}
            {(virtualServers.some((v) => v.id === sid) ? virtualServers : [{ id: sid, name: '' }, ...virtualServers]).map((v) => (
              <SelectItem key={v.id} value={String(v.id)}>{v.name ? `${v.name} (#${v.id})` : `#${v.id}`}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}
