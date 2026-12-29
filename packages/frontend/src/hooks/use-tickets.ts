import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ticketsApi, type TicketQuery } from '@/api/tickets.api';
import { errorReason } from '@/lib/ts-errors';
import { useAuthStore } from '@/stores/auth.store';
import { useServerStore } from '@/stores/server.store';
import { useSelectedServer } from './use-servers';

const LIVE = { refetchInterval: 30_000, staleTime: 0 } as const;

/** While a filter changes the list before stays, but never the one of another server. */
export function useTickets(q: TicketQuery) {
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return useQuery({
    ...LIVE, queryKey: ['tickets', c, s, 'list', q], queryFn: () => ticketsApi.list(c!, s!, q), enabled: !!c && !!s,
    placeholderData: (before, query) => (query?.queryKey[1] === c && query?.queryKey[2] === s ? before : undefined),
  });
}

export function useTicket(id: number) {
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return useQuery({ ...LIVE, queryKey: ['tickets', c, s, 'one', id], queryFn: () => ticketsApi.get(c!, s!, id), enabled: !!c && !!s });
}

/** How many tickets wait for the team on the selected virtual server: the number in the menu. */
export function useOpenTickets(): number {
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const may = useAuthStore((st) => st.can('tickets.manage'));
  const { hasWebQuery } = useSelectedServer();
  return useQuery({ ...LIVE, queryKey: ['tickets', c, s, 'count'], queryFn: () => ticketsApi.count(c!, s!), enabled: may && hasWebQuery && !!c && !!s }).data ?? 0;
}

/** One write; everything shown about the virtual server's tickets is read again. */
export function useTicketAction<A>(run: (c: number, s: number, args: A) => Promise<unknown>, done: string) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  return useMutation({
    mutationFn: (args: A) => run(c!, s!, args),
    onSuccess: () => { toast.success(done); },
    onError: (err) => { toast.error(errorReason(err, t)); },
    // Not awaited: a deleted ticket would be asked for again before its page is left.
    onSettled: () => { void qc.invalidateQueries({ queryKey: ['tickets', c, s] }); },
  });
}
