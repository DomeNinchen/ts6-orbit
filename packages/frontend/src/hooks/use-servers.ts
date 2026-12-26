import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { serversApi } from '../api/servers.api';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router';
import { useServerStore } from '../stores/server.store';
import { canShowAllServers } from '../lib/server-scope';

/** One virtual server, for what can be shown for another one than the selected. */
export interface ServerRef {
  configId: number;
  sid: number;
}

/** Whether this page shows all servers right now: chosen in the header, and the page is one that can. */
export function useAllServers(): boolean {
  const { pathname, search } = useLocation();
  const allServers = useServerStore((s) => s.allServers);
  return allServers && canShowAllServers(pathname, search);
}

export function useServers() {
  return useQuery({
    queryKey: ['servers'],
    queryFn: serversApi.list,
  });
}

/** Opens Settings -> Streaming on this connection, whatever the header shows: the settings belong to the connection (#596). */
export function useOpenStreamSettings() {
  const navigate = useNavigate();
  return (configId: number) => {
    // Read on the click: a toast keeps this function while the header may move on to another connection.
    const { selectedConfigId, setServer, setAllServers } = useServerStore.getState();
    setAllServers(false);
    if (configId !== selectedConfigId) setServer(configId);
    navigate('/settings?tab=streaming');
  };
}

/** Names the server something belongs to: connection name + virtual server (#589); the id only when the name is not in the list. */
export function useServerLabel() {
  const { t } = useTranslation();
  const { data: servers } = useServers();
  return (item: { serverConfigId: number; virtualServerId: number }): string => t('pages.botList.serverBadge', {
    name: (Array.isArray(servers) && servers.find((s: any) => s.id === item.serverConfigId)?.name) || t('pages.botList.serverHash', { id: item.serverConfigId }),
    vs: item.virtualServerId,
  });
}

/**
 * What the connection a server list entry describes can do. A connection without
 * an API key has no WebQuery (only the music bots and what runs over the voice
 * connection work on it); one without an SSH login has no live events for bot
 * flows. A flag the backend did not send (an older backend) counts as "can", and
 * so does an entry that is not there (yet), so nothing flickers away while the
 * list loads.
 */
export function serverCapabilities(server: any | undefined) {
  return {
    hasWebQuery: server ? server.hasWebQuery !== false : true,
    hasSsh: server ? !!server.hasSshCredentials : true,
  };
}

/**
 * The connection chosen in the header, unless another one is given, with what it can do - what the sidebar and the route guards hide pages by.
 * `loaded` is false until the server list has arrived: until then nothing is known about the connection, and
 * whatever asks WebQuery on its behalf has to wait (after a reload the chosen connection is remembered, the list is not).
 */
export function useSelectedServer(given?: number) {
  const { selectedConfigId } = useServerStore();
  const configId = given ?? selectedConfigId;
  const { data: servers, isFetched } = useServers();
  const server = Array.isArray(servers) ? servers.find((s: any) => s.id === configId) : undefined;
  // isFetched rather than !isPending: a page that asks for a failed list again would otherwise be taken away by its own loader, forever.
  return { server, loaded: isFetched, ...serverCapabilities(server) };
}

/** Of the selected connection, unless another one is given. `untilLoaded` keeps asking every 10 seconds as long as there is no list, so a page notices when an unreachable server is back. */
export function useVirtualServers({ configId: given, untilLoaded = false }: { configId?: number; untilLoaded?: boolean } = {}) {
  const { selectedConfigId } = useServerStore();
  const configId = given ?? selectedConfigId;
  // The virtual server list is a WebQuery call: a connection without one has nothing to list.
  const { hasWebQuery, loaded } = useSelectedServer(given);
  return useQuery({
    queryKey: ['virtual-servers', configId],
    queryFn: () => serversApi.listVirtual(configId!),
    enabled: !!configId && loaded && hasWebQuery,
    refetchInterval: (query) => (untilLoaded && query.state.data === undefined ? 10_000 : false),
  });
}

/** Of the selected virtual server, unless another one is given. */
export function useVirtualServerInfo(server?: ServerRef) {
  const { selectedConfigId, selectedSid } = useServerStore();
  const { configId, sid } = server ?? { configId: selectedConfigId, sid: selectedSid };
  return useQuery({
    queryKey: ['virtual-server-info', configId, sid],
    queryFn: () => serversApi.getVirtualInfo(configId!, sid!),
    enabled: !!configId && !!sid,
  });
}

export function useEditVirtualServer() {
  const qc = useQueryClient();
  const { selectedConfigId, selectedSid } = useServerStore();
  return useMutation({
    mutationFn: (data: any) => serversApi.editVirtual(selectedConfigId!, selectedSid!, data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['virtual-server-info', selectedConfigId, selectedSid] }),
  });
}

export function useHostInfo(configId: number) {
  return useQuery({
    queryKey: ['host-info-stats', configId],
    queryFn: () => serversApi.hostInfo(configId),
    refetchInterval: 10_000,
  });
}

export function useConnectionInfo({ configId, sid }: ServerRef) {
  return useQuery({
    queryKey: ['connection-info', configId, sid],
    queryFn: () => serversApi.getConnectionInfo(configId, sid),
    refetchInterval: 10_000,
  });
}

export function useCreateServer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: any) => serversApi.create(data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['servers'] }),
  });
}

export function useCreateVirtualServer(configId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: any) => serversApi.createVirtual(configId, data),
    // Of every connection: two of them can lead to the same TeamSpeak server.
    onSuccess: () => qc.invalidateQueries({ queryKey: ['virtual-servers'] }),
  });
}

export function useTestConnection() {
  return useMutation({
    mutationFn: (id: number) => serversApi.test(id),
  });
}
