// Approvals bot flows ask for before a critical action (#49): the list and the decision.
import { Router, Request, Response } from 'express';
import type { FlowApprovalItem } from '@ts6/common';
import { requirePermission } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { withAvatars } from '../utils/user-avatar.js';
import { grantCovers, grantOf, type Grant } from '../utils/vs-access.js';
import type { BotEngine } from '../bot-engine/engine.js';

export const flowApprovalRoutes: Router = Router();

/** Decided approvals the list shows besides every pending one. */
const RECENT_DECIDED = 50;

/** Whether this role may decide an approval whose node names these roles (empty = everyone with bots.approve). */
export function roleMayDecide(role: string, approverRoles: string): boolean {
  if (role === 'admin') return true;
  const roles = approverRoles.split(',').map((r) => r.trim()).filter(Boolean);
  return roles.length === 0 || roles.includes(role);
}

const include = { flow: { select: { serverConfigId: true, virtualServerId: true } } } as const;

interface OnServer { serverConfigId?: number; virtualServerId?: number }

/** An id from the query string; undefined when it was not sent. */
function idParam(raw: unknown, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw new AppError(400, `${name} must be a positive whole number`);
  return id;
}

/** The approvals of the virtual servers the caller can reach, by `where`, of the flows `on` one server when given. */
async function visible(req: Request, where: object, take?: number, on: OnServer = {}): Promise<any[]> {
  const prisma = req.app.locals.prisma;
  const isAdmin = req.user!.role === 'admin';
  const rows = await prisma.flowApproval.findMany({
    where: { ...where, flow: isAdmin ? on : { ...on, serverConfig: { userAccess: { some: { userId: req.user!.id } } } } },
    include, orderBy: { id: 'desc' }, take,
  });
  if (isAdmin) return rows;
  const grants = new Map<number, Grant | null>();
  for (const id of new Set<number>(rows.map((r: any) => r.flow.serverConfigId))) grants.set(id, await grantOf(prisma, req.user!.id, id));
  return rows.filter((r: any) => grantCovers(grants.get(r.flow.serverConfigId) ?? null, r.flow.virtualServerId));
}

function toItem(row: any, role: string): FlowApprovalItem {
  let context;
  try { context = JSON.parse(row.context); } catch { context = { text: '', eventData: {}, actions: [] }; }
  return {
    id: row.id, flowId: row.flowId, flowName: row.flowName, serverConfigId: row.flow.serverConfigId, virtualServerId: row.flow.virtualServerId,
    executionId: row.executionId, triggeredBy: row.triggeredBy, status: row.status, context,
    createdAt: row.createdAt.toISOString(), expiresAt: row.expiresAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null, decidedBy: row.decidedBy,
    mayDecide: row.status === 'pending' && roleMayDecide(role, row.approverRoles),
  };
}

// Every pending approval plus the newest decided ones, of the virtual servers the caller can reach.
// ?configId= and ?sid= narrow only the decided ones: a pending one on another server must not run out unnoticed.
flowApprovalRoutes.get('/', requirePermission('bots.approve'), async (req: Request, res: Response, next) => {
  try {
    const role = req.user!.role;
    const pending = await visible(req, { status: 'pending' });
    const on = { serverConfigId: idParam(req.query.configId, 'configId'), virtualServerId: idParam(req.query.sid, 'sid') };
    const recent = (await visible(req, { status: { not: 'pending' } }, RECENT_DECIDED, on)).map((r) => toItem(r, role));
    res.json({
      pending: pending.map((r) => toItem(r, role)),
      // An approval that ran out carries 'System', which is nobody's username here.
      recent: await withAvatars(req.app.locals.prisma, recent, (i) => ({ name: i.decidedBy === 'System' ? null : i.decidedBy, at: i.decidedAt })),
    });
  } catch (err) { next(err); }
});

flowApprovalRoutes.post('/:id/decide', requirePermission('bots.approve'), async (req: Request, res: Response, next) => {
  try {
    const decision = req.body?.decision;
    if (decision !== 'approve' && decision !== 'reject') throw new AppError(400, "decision must be 'approve' or 'reject'");
    const id = Number(req.params.id);
    const [row] = Number.isInteger(id) ? await visible(req, { id }) : [];
    if (!row) throw new AppError(404, 'Approval not found');
    if (!roleMayDecide(req.user!.role, row.approverRoles)) throw new AppError(403, 'This flow lets other roles decide this approval', undefined, 'APPROVAL_ROLE');
    const engine = req.app.locals.botEngine as BotEngine;
    const result = await engine.decideApproval(id, decision === 'approve' ? 'approved' : 'rejected', req.user!.username);
    if (result === 'gone') throw new AppError(409, 'This approval was already decided or has expired', undefined, 'APPROVAL_GONE');
    if (result === 'cancelled') throw new AppError(409, 'The execution was cancelled while the approval waited: by hand, or because the flow was switched off', undefined, 'APPROVAL_FLOW_OFF');
    res.json({ status: decision === 'approve' ? 'approved' : 'rejected' });
  } catch (err) { next(err); }
});
