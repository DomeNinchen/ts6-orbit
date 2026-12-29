import { portalTicketDays, type PortalTicketSummary, type TicketStatus, type TicketSummary, type TicketView } from '@ts6/common';
import type { PortalTicket, PortalTicketMessage, PrismaClient } from '../generated/prisma/client.js';
import { parseNotice, type WaitingMessage } from './moderation-notices.js';
import { getPortalSettings } from './portal.js';
import { withAvatars } from './user-avatar.js';

// Support tickets (#706): what the portal's routes, the team's routes and the jobs share.

export interface VsRef { serverConfigId: number; sid: number }

export const toPortalSummary = (t: PortalTicket): PortalTicketSummary => ({
  id: t.id, subject: t.subject, status: t.status as TicketStatus, createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString(),
});

export const toTicketSummary = (t: PortalTicket): TicketSummary => ({ ...toPortalSummary(t), uid: t.uid, nickname: t.nickname });

/** A ticket with its messages, oldest first; null when it is not (or no longer) one of `where`. */
export const findTicket = (prisma: PrismaClient, where: VsRef & { id: number; uid?: string }) =>
  prisma.portalTicket.findFirst({ where, include: { messages: { orderBy: { id: 'asc' } } } });

export async function toTicketView(prisma: PrismaClient, t: PortalTicket & { messages: PortalTicketMessage[] }): Promise<TicketView> {
  return {
    ...toTicketSummary(t), closedAt: t.closedAt?.toISOString() ?? null, closedBy: t.closedBy,
    messages: (await withAvatars(prisma, t.messages, (m) => ({ id: m.authorUserId }))).map((m) => ({
      id: m.id, author: m.author, text: m.text, createdAt: m.createdAt.toISOString(), notice: parseNotice(m.notice),
      ...(m.userAvatar && { userAvatar: m.userAvatar }),
    })),
  };
}

/**
 * Adds a message and with it opens the ticket (again) for the other side. Null when the ticket is gone:
 * somebody deleted it while this one was written.
 */
export function addMessage(prisma: PrismaClient, where: VsRef & { id: number; uid?: string }, message: { text: string; author?: string; authorUserId?: number }): Promise<PortalTicketMessage | null> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.portalTicket.updateMany({
      where, data: { status: message.author === undefined ? 'open' : 'answered', updatedAt: new Date(), closedAt: null, closedBy: null },
    });
    return count === 0 ? null : tx.portalTicketMessage.create({ data: { ticketId: where.id, ...message } });
  });
}

/** False when there was nothing to close. `closedBy` null: the ticket's own user. */
export async function closeTicket(prisma: PrismaClient, where: VsRef & { id: number; uid?: string }, closedBy: string | null): Promise<boolean> {
  const now = new Date();
  return (await prisma.portalTicket.updateMany({ where: { ...where, status: { not: 'closed' } }, data: { status: 'closed', closedAt: now, closedBy, updatedAt: now } })).count > 0;
}

/** The answers whose user was offline. */
export async function waitingAnswers(prisma: PrismaClient): Promise<WaitingMessage[]> {
  const rows = await prisma.portalTicketMessage.findMany({ where: { pendingNotice: { not: null } }, orderBy: { id: 'asc' }, include: { ticket: true } });
  return rows.map(({ id, ticket, pendingNotice, notice, createdAt }) => ({
    serverConfigId: ticket.serverConfigId, sid: ticket.sid, uid: ticket.uid, text: pendingNotice!, since: createdAt, notice: parseNotice(notice), over: false,
    finish: (n) => prisma.portalTicketMessage.updateMany({ where: { id }, data: { pendingNotice: null, notice: JSON.stringify(n) } }),
  }));
}

/** Deletes the closed tickets whose time is up, per virtual server as its portal settings say. */
export async function pruneTickets(prisma: PrismaClient, now = Date.now()): Promise<number> {
  let deleted = 0;
  for (const { serverConfigId, sid } of await prisma.portalTicket.findMany({ where: { status: 'closed' }, distinct: ['serverConfigId', 'sid'], select: { serverConfigId: true, sid: true } })) {
    const cutoff = new Date(now - portalTicketDays(await getPortalSettings(prisma, serverConfigId, sid)) * 86_400_000);
    deleted += (await prisma.portalTicket.deleteMany({ where: { serverConfigId, sid, status: 'closed', closedAt: { lt: cutoff } } })).count;
  }
  return deleted;
}

export function startTicketPruner(prisma: PrismaClient): void {
  const run = () => pruneTickets(prisma).catch((err) => console.warn(`[Tickets] Deleting old tickets failed: ${err.message}`));
  void run();
  setInterval(run, 60 * 60_000).unref?.();
}
