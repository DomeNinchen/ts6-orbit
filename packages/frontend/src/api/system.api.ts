import { useQuery } from '@tanstack/react-query';
import type { SystemStatus } from '@ts6/common';
import api from './client';

/** How the manager itself is doing (admins only), kept current for the System page and the dashboard tile. */
export const useSystemStatus = () => useQuery({
  queryKey: ['system-status'],
  queryFn: (): Promise<SystemStatus> => api.get('/system').then((r) => r.data),
  refetchInterval: 10_000,
});
