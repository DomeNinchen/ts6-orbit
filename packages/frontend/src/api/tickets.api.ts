import type { TicketList, TicketView } from '@ts6/common';
import api from './client';

const base = (configId: number, sid: number) => `/servers/${configId}/vs/${sid}/tickets`;

export interface TicketQuery { status?: 'active' | 'closed'; q?: string }

export const ticketsApi = {
  list: (c: number, s: number, params: TicketQuery) => api.get(base(c, s), { params }).then((r) => r.data as TicketList),
  /** Those that wait for the team. */
  count: (c: number, s: number) => api.get(`${base(c, s)}/count`).then((r) => (r.data as { open: number }).open),
  get: (c: number, s: number, id: number) => api.get(`${base(c, s)}/${id}`).then((r) => r.data as TicketView),
  answer: (c: number, s: number, id: number, ticketText: string) => api.post(`${base(c, s)}/${id}/messages`, { ticketText }).then((r) => r.data as TicketView),
  close: (c: number, s: number, id: number) => api.post(`${base(c, s)}/${id}/close`).then((r) => r.data as TicketView),
  delete: (c: number, s: number, id: number) => api.delete(`${base(c, s)}/${id}`),
};
