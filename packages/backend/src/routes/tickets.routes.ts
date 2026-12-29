import { Router, Request, Response } from 'express';
import { TICKET_LIMITS, ticketAnswerMessage, type ModerationWarningNotice, type TicketList } from '@ts6/common';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../middleware/error-handler.js';
import { requireRole } from '../middleware/rbac.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { tellClient } from '../utils/moderation-notices.js';
import { targetIds } from '../utils/protected-groups.js';
import { addMessage, closeTicket, findTicket, toTicketSummary, toTicketView } from '../utils/tickets.js';
import { ticketText } from './portal-tickets.routes.js';

// The team's side of the support tickets (#706), behind tickets.manage. Deleting one is for admins.
export const ticketRoutes: Router = Router({ mergeParams: true });

/** The newest tickets a list answers with; the search runs over all of them. */
const LIST_MAX = 500;

const prismaOf = (req: Request) => req.app.locals.prisma as PrismaClient;
const vsOf = (req: Request) => ({ serverConfigId: Number.parseInt(String(req.params.configId)), sid: Number.parseInt(String(req.params.sid)) });
const one = (req: Request) => ({ ...vsOf(req), id: targetIds([req.params.id], 'id')[0] });
const GONE = () => new AppError(404, 'This ticket no longer exists', undefined, 'TICKET_GONE');

async function view(req: Request) {
  const t = await findTicket(prismaOf(req), one(req));
  if (!t) throw GONE();
  return toTicketView(prismaOf(req), t);
}

// ?status=active (not closed, those that wait for the team first) | closed; ?q= in subject, nickname, unique ID and number.
ticketRoutes.get('/', async (req: Request, res: Response, next) => {
  try {
    const { status } = req.query;
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const number = /^#?(\d{1,9})$/.exec(q)?.[1];
    const where: Prisma.PortalTicketWhereInput = {
      ...vsOf(req),
      ...(status === 'active' ? { status: { not: 'closed' } } : status === 'closed' ? { status } : {}),
      ...(q && { OR: [{ subject: { contains: q } }, { nickname: { contains: q } }, { uid: { contains: q } }, ...(number ? [{ id: Number(number) }] : [])] }),
    };
    const [rows, total] = await Promise.all([
      prismaOf(req).portalTicket.findMany({ where, orderBy: [...(status === 'active' ? [{ status: 'desc' } as const] : []), { updatedAt: 'desc' }], take: LIST_MAX }),
      prismaOf(req).portalTicket.count({ where }),
    ]);
    res.json({ items: rows.map(toTicketSummary), total } satisfies TicketList);
  } catch (err) { next(err); }
});

// How many wait for the team: the number in the menu.
ticketRoutes.get('/count', async (req: Request, res: Response, next) => {
  try {
    res.json({ open: await prismaOf(req).portalTicket.count({ where: { ...vsOf(req), status: 'open' } }) });
  } catch (err) { next(err); }
});

ticketRoutes.get('/:id', async (req: Request, res: Response, next) => {
  try { res.json(await view(req)); } catch (err) { next(err); }
});

/** Sends an answer to TeamSpeak. Without a connection, or with the virtual server stopped (asking it would start it halfway), it waits for the job. */
async function tell(req: Request, uid: string, text: string, subject: string): Promise<{ notice: ModerationWarningNotice; pending: boolean }> {
  const { serverConfigId, sid } = vsOf(req);
  const client = (req.app.locals.connectionPool as ConnectionPool).tryGetClient(serverConfigId);
  const servers = await client?.execute(0, 'serverlist').catch(() => null) as Array<Record<string, unknown>> | null | undefined;
  if (!client || !servers?.some((s) => Number(s.virtualserver_id) === sid && String(s.virtualserver_status) === 'online')) {
    return { notice: { at: new Date().toISOString(), sent: [], waiting: true }, pending: true };
  }
  return tellClient(client, sid, uid, text, subject);
}

ticketRoutes.post('/:id/messages', async (req: Request, res: Response, next) => {
  try {
    const prisma = prismaOf(req);
    // Named so that the change log leaves it out: what is written here is between the user and the team.
    const text = ticketText(req.body?.ticketText, 'text', TICKET_LIMITS.textMax);
    const ticket = await prisma.portalTicket.findFirst({ where: one(req) });
    const answer = ticket && await addMessage(prisma, one(req), { text, author: req.user!.username, authorUserId: req.user!.id });
    if (!ticket || !answer) throw GONE();
    const message = ticketAnswerMessage(ticket, text);
    const { notice, pending } = await tell(req, ticket.uid, message, `Ticket #${ticket.id}: ${ticket.subject}`);
    await prisma.portalTicketMessage.updateMany({ where: { id: answer.id }, data: { notice: JSON.stringify(notice), pendingNotice: pending ? message : null } });
    res.status(201).json(await view(req));
  } catch (err) { next(err); }
});

ticketRoutes.post('/:id/close', async (req: Request, res: Response, next) => {
  try {
    // Closed by its user in the meantime is what was asked for.
    await closeTicket(prismaOf(req), one(req), req.user!.username);
    res.json(await view(req));
  } catch (err) { next(err); }
});

ticketRoutes.delete('/:id', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    if ((await prismaOf(req).portalTicket.deleteMany({ where: one(req) })).count === 0) throw GONE();
    res.status(204).send();
  } catch (err) { next(err); }
});
