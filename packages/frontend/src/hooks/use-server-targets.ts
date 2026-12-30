import { useQueries } from '@tanstack/react-query';
import { serversApi } from '@/api/servers.api';
import { serverCapabilities, useServers } from '@/hooks/use-servers';

export interface ServerTarget { key: string; configId: number; sid: number; name: string; connection: string; running: boolean }

export const targetKey = (configId: number, sid: number) => `${configId}/${sid}`;

/** Every virtual server of the connections with WebQuery, by connection, to choose several of. */
export function useServerTargets() {
  const { data: servers, error } = useServers();
  const connections: { id: number; name: string }[] = (Array.isArray(servers) ? servers : []).filter((s: any) => s.enabled && serverCapabilities(s).hasWebQuery);
  const lists = useQueries({
    queries: connections.map(({ id }) => ({ queryKey: ['virtual-servers', id], queryFn: () => serversApi.listVirtual(id) })),
  });
  const groups = connections.map((c, i) => ({
    ...c,
    error: lists[i].data === undefined ? lists[i].error : null,
    servers: [lists[i].data ?? []].flat().map((v: any): ServerTarget => ({
      key: targetKey(c.id, Number(v.virtualserver_id)), configId: c.id, sid: Number(v.virtualserver_id), connection: c.name,
      name: String(v.virtualserver_name || `#${v.virtualserver_id}`), running: v.virtualserver_status === 'online',
    })),
  }));
  return { groups, loaded: !!servers, error: servers ? null : error };
}
