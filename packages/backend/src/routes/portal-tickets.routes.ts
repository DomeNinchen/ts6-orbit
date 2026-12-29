import { Router, Request, Response, NextFunction } from 'express';
import { TICKET_LIMITS, type PortalTicketView } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../middleware/error-handler.js';
import { ChangeLimiter, oneAtATime } from '../utils/portal-groups.js';
import { addMessage, closeTicket, findTicket, toPortalSummary } from '../utils/tickets.js';

// The portal function "Support" (#706), mounted behind portalAuth and requirePortalFeature('tickets'): the
// signed-in identity's own tickets. Nothing here says who of the team answered or closed.
export const portalTicketRoutes: Router = Router();

const L = TICKET_LIMITS;
export const portalTicketLimiter = new ChangeLimiter(L.messagesPerHour, 60 * 60_000);

const prismaOf = (req: Request) => req.app.locals.prisma as PrismaClient;
function mine(req: Request) {
  const { serverConfigId, sid, uid } = req.portalUser!;
  return { serverConfigId, sid, uid };
}
const one = (req: Request) => ({ ...mine(req), id: Number.parseInt(String(req.params.id)) || 0 });
const GONE = () => new AppError(404, 'This ticket no longer exists', undefined, 'TICKET_GONE');

/** Trimmed text, or a refusal naming the field and its limit. */
export function ticketText(value: unknown, field: 'subject' | 'text', max: number): string {
  const t = typeof value === 'string' ? value.trim() : '';
  if (!t || t.length > max || (field === 'subject' && /[\u0000-\u001f\u007f]/.test(t))) throw new AppError(400, `${field} must have 1 to ${max} characters`, field, 'TICKET_INVALID');
  return t;
}

/** Writing: one after the other per identity, so that the limits count right. */
function write(run: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try { await oneAtATime(req.portalUser!.id, () => run(req, res)); } catch (err) { next(err); }
  };
}

/** Room for one more ticket that is not closed; and one more message this hour. */
async function assertRoom(req: Request, opensOne: boolean): Promise<void> {
  if (opensOne && await prismaOf(req).portalTicket.count({ where: { ...mine(req), status: { not: 'closed' } } }) >= L.notClosedMax) {
    throw new AppError(409, `You already have ${L.notClosedMax} tickets that are not closed`, String(L.notClosedMax), 'TICKET_LIMIT');
  }
  if (!portalTicketLimiter.take(req.portalUser!.id)) throw new AppError(429, 'Too many messages, please try again later', undefined, 'TICKET_TOO_FAST');
}

portalTicketRoutes.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json((await prismaOf(req).portalTicket.findMany({ where: mine(req), orderBy: { updatedAt: 'desc' }, take: 100 })).map(toPortalSummary));
  } catch (err) { next(err); }
});

portalTicketRoutes.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const t = await findTicket(prismaOf(req), one(req));
    if (!t) throw GONE();
    res.json({
      ...toPortalSummary(t), messages: t.messages.map((m) => ({ id: m.id, fromTeam: m.author !== null, text: m.text, createdAt: m.createdAt.toISOString() })),
    } satisfies PortalTicketView);
  } catch (err) { next(err); }
});

portalTicketRoutes.post('/', write(async (req, res) => {
  const subject = ticketText(req.body?.subject, 'subject', L.subjectMax);
  const text = ticketText(req.body?.text, 'text', L.textMax);
  await assertRoom(req, true);
  const t = await prismaOf(req).portalTicket.create({ data: { ...mine(req), nickname: req.portalUser!.nickname, subject, messages: { create: { text } } } });
  res.status(201).json(toPortalSummary(t));
}));

portalTicketRoutes.post('/:id/messages', write(async (req, res) => {
  const text = ticketText(req.body?.text, 'text', L.textMax);
  const t = await prismaOf(req).portalTicket.findFirst({ where: one(req) });
  if (!t) throw GONE();
  await assertRoom(req, t.status === 'closed');
  if (!(await addMessage(prismaOf(req), one(req), { text }))) throw GONE();
  res.status(204).send();
}));

portalTicketRoutes.post('/:id/close', write(async (req, res) => {
  // Closed by the team in the meantime is what was asked for.
  if (!(await closeTicket(prismaOf(req), one(req), null)) && !(await prismaOf(req).portalTicket.findFirst({ where: one(req) }))) throw GONE();
  res.status(204).send();
}));
