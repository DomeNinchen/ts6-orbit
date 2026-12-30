import { Router, Request, Response } from 'express';
import { requirePermission, requireRole } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { grantCovers, grantOf, type Grant } from '../utils/vs-access.js';
import { flowLogicKey, withStoredImport } from '../utils/flow-approval.js';
import { assertSubflowCalls, calledSubflowIds, callersOf, loadCallGraph, reachableSubflows, type CallGraphFlow } from '../utils/subflows.js';
import { assertSecretFields, assertSecretsExist, missingSecrets } from '../utils/bot-secrets.js';
import { flowVersionsKept, recordFlowVersion } from '../utils/flow-versions.js';
import { flowMetrics } from '../utils/flow-metrics.js';
import { globalVariableUses } from '../utils/global-variable-uses.js';
import { withAvatars } from '../utils/user-avatar.js';
import type { BotEngine } from '../bot-engine/engine.js';
import {
  FLOW_VERSION_NOTE_MAX,
  FLOW_TEST_MAX_FLOW_BYTES, FLOW_TEST_MAX_FORCED, flowToTemplate, renameFlowSecrets, SECRET_NAME_PATTERN, flowTemplateUpdate, flowTemplateWarnings, parseFlowTemplate, templateNodes, templateToFlowData,
  type FlowTemplateEdge, type FlowTemplateFile, type FlowTemplateNode, type FlowTemplateUpdate, type ImportedTemplateRef,
} from '@ts6/common';

export const botRoutes: Router = Router();

function isImported(flowData: string): boolean {
  try {
    return !!JSON.parse(flowData)?.imported;
  } catch {
    return false;
  }
}

/** Inactive Channels / Inactive Clients nodes with dry run switched off: they really delete. */
export function reallyDeletingNodes(flowData: any): string[] {
  const nodes = Array.isArray(flowData?.nodes) ? flowData.nodes : [];
  return nodes.filter((n: any) => {
    const type = n.type === 'action' ? n.data?.actionType : String(n.type ?? '').replace(/^action_/, '');
    const dryRun = n.type === 'action' ? n.data?.dryRun : n.config?.dryRun;
    return (type === 'inactiveChannels' || type === 'inactiveClients') && (dryRun === false || dryRun === 'false');
  }).map((n: any) => String(n.id));
}

/** The really deleting nodes a run of this flow can reach: its own, and those of the subflows it calls (as <subflow id>:<node id>). */
function deletingNodes(flowData: any, graph: Map<number, CallGraphFlow>): string[] {
  return [...reallyDeletingNodes(flowData), ...reachableSubflows(graph, calledSubflowIds(flowData)).flatMap((s) => reallyDeletingNodes(s.flowData).map((id) => `${s.id}:${id}`))];
}

const confirmDeletesError = () =>
  new AppError(409, 'This flow really deletes (dry run is off); confirm to switch it on', undefined, 'CONFIRM_DELETES');

/**
 * Bot Flows aren't mounted under /api/servers/:configId (see app.ts), so
 * they don't get the requireServerAccess middleware other per-server
 * resources do. Same check, applied manually once the target
 * serverConfigId is known (from the request body for create, or looked up
 * from the existing row for everything else). A flow runs on one virtual
 * server, so the grant has to cover that one too (utils/vs-access.ts).
 */
export async function assertServerAccess(req: Request, prisma: any, serverConfigId: number, virtualServerId: number): Promise<void> {
  if (req.user!.role === 'admin') return;
  const grant = await grantOf(prisma, req.user!.id, serverConfigId);
  if (!grant) throw new AppError(403, 'No access to this server');
  if (!grantCovers(grant, virtualServerId)) throw new AppError(403, 'No access to this virtual server');
}

botRoutes.get('/', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const isAdmin = req.user!.role === 'admin';
    const all = await prisma.botFlow.findMany({
      where: isAdmin ? undefined : {
        serverConfig: { userAccess: { some: { userId: req.user!.id } } },
      },
      include: { _count: { select: { executions: { where: { status: { not: 'dropped' } } } } } },
      orderBy: { id: 'asc' },
    });
    const grants = new Map<number, Grant | null>();
    for (const id of new Set<number>(all.map((b: any) => b.serverConfigId))) {
      grants.set(id, isAdmin ? null : await grantOf(prisma, req.user!.id, id));
    }
    const bots = isAdmin ? all : all.filter((b: any) => grantCovers(grants.get(b.serverConfigId) ?? null, b.virtualServerId));
    // Triggers dropped at the concurrency limit, one row per flow, trigger type and minute (see BotEngine.recordDrop).
    const dropRows = await prisma.botExecution.findMany({
      where: { status: 'dropped', startedAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }, flowId: { in: bots.map((b: any) => b.id) } },
      select: { flowId: true, triggerData: true },
    });
    const dropped = new Map<number, number>();
    for (const row of dropRows) {
      const count = Number(JSON.parse(row.triggerData || '{}').dropped) || 0;
      dropped.set(row.flowId, (dropped.get(row.flowId) || 0) + count);
    }
    const list = bots.map((b: any) => ({
      id: b.id, name: b.name, description: b.description,
      serverConfigId: b.serverConfigId, virtualServerId: b.virtualServerId,
      enabled: b.enabled, kind: b.kind, version: b.version, createdAt: b.createdAt, updatedAt: b.updatedAt,
      imported: isImported(b.flowData), approvedAt: b.approvedAt, approvedBy: b.approvedBy,
      executionCount: b._count.executions,
      droppedLast24h: dropped.get(b.id) || 0,
      querySecretCalls: b.querySecretCalls, querySecretLastAt: b.querySecretLastAt,
    }));
    res.json(await withAvatars(prisma, list, (b: any) => ({ name: b.approvedBy, at: b.approvedAt })));
  } catch (err) { next(err); }
});

// The flow list above is what the Dashboard shows every role. A single flow's
// full definition (flowData: node settings, webhook paths, message texts), its
// executions and their logs are only read by the Bot Flows editor, which is open
// to admins and bot operators - not to viewers or music operators.
botRoutes.get('/:botId', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const bot = await prisma.botFlow.findUnique({ where: { id: Number.parseInt(String(req.params.botId)) } });
    if (!bot) throw new AppError(404, 'Bot flow not found');
    await assertServerAccess(req, prisma, bot.serverConfigId, bot.virtualServerId);
    // A subflow says which flows use it (his "Aufgerufen von").
    const calledBy = bot.kind === 'subflow'
      ? callersOf(await loadCallGraph(prisma, bot.serverConfigId, bot.virtualServerId), bot.id).map((f) => ({ id: f.id, name: f.name, kind: f.kind }))
      : undefined;
    res.json({
      ...bot,
      flowData: JSON.parse(bot.flowData),
      ...(calledBy && { calledBy }),
    });
  } catch (err) { next(err); }
});

botRoutes.post('/', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const { name, description, serverConfigId, virtualServerId, flowData, kind } = req.body;
    if (kind !== undefined && kind !== 'flow' && kind !== 'subflow') throw new AppError(400, 'kind must be flow or subflow');

    const parsedConfigId = Number.parseInt(serverConfigId);
    if (!name || Number.isNaN(parsedConfigId)) {
      return res.status(400).json({ error: 'Name and valid serverConfigId are required' });
    }
    const parsedSid = Number.parseInt(virtualServerId) || 1;
    await assertServerAccess(req, prisma, parsedConfigId, parsedSid);

    // Verify server config exists
    const serverConfig = await prisma.tsServerConfig.findUnique({ where: { id: parsedConfigId } });
    if (!serverConfig) {
      return res.status(400).json({ error: `Server config ${parsedConfigId} does not exist` });
    }
    if (flowData) {
      assertSecretFields(flowData);
      assertSubflowCalls(await loadCallGraph(prisma, parsedConfigId, parsedSid), null, flowData);
    }

    const bot = await prisma.botFlow.create({
      data: {
        name, description,
        kind: kind ?? 'flow',
        serverConfigId: parsedConfigId,
        virtualServerId: parsedSid,
        // Only the import route marks a flow as imported.
        flowData: flowData ? JSON.stringify(withStoredImport(flowData, null)) : '{"nodes":[],"edges":[]}',
      },
    });
    await recordFlowVersion(prisma, await flowVersionsKept(prisma), bot.id, bot.flowData, { createdBy: req.user!.username, source: 'create' });
    res.status(201).json({ id: bot.id, name: bot.name });
  } catch (err) { next(err); }
});

botRoutes.put('/:botId', requirePermission('bots.manage'), (req: Request, res: Response, next) => updateFlow(req, res, next));

/**
 * Saves a flow (PUT /:botId) or puts an older version back (restore, #48 - with every check a save has:
 * subflow calls, confirming deletes, secrets, approval). A changed flowData is kept as a new version.
 */
async function updateFlow(req: Request, res: Response, next: (err?: unknown) => void, restore?: { versionId: number }) {
  try {
    const prisma = req.app.locals.prisma;
    const botId = Number.parseInt(String(req.params.botId));
    const existing = await prisma.botFlow.findUnique({ where: { id: botId } });
    if (!existing) throw new AppError(404, 'Bot flow not found');
    await assertServerAccess(req, prisma, existing.serverConfigId, existing.virtualServerId);

    const data: any = {};
    if (req.body.name !== undefined) data.name = req.body.name;
    if (req.body.description !== undefined) data.description = req.body.description;
    if (req.body.strictVariables !== undefined) {
      if (typeof req.body.strictVariables !== 'boolean') throw new AppError(400, 'strictVariables must be true or false');
      data.strictVariables = req.body.strictVariables;
    }
    const isAdmin = req.user!.role === 'admin';
    const isSubflow = existing.kind === 'subflow';
    const stored = JSON.parse(existing.flowData);
    // The import mark stays as stored; an approved imported flow whose behaviour a non-admin changes needs an
    // admin again, so a running one is switched off (his decision 5).
    let approvalRevoked = false;
    let next = stored;
    if (req.body.flowData !== undefined) {
      assertSecretFields(req.body.flowData);
      next = withStoredImport(req.body.flowData ?? {}, stored);
      data.flowData = JSON.stringify(next);
      if (next.imported && existing.approvedAt && !isAdmin && flowLogicKey(next) !== flowLogicKey(stored)) {
        Object.assign(data, { approvedAt: null, approvedBy: null, enabled: false });
        approvalRevoked = true;
      }
    }
    if (req.body.serverConfigId !== undefined) data.serverConfigId = Number.parseInt(req.body.serverConfigId);
    if (req.body.virtualServerId !== undefined) data.virtualServerId = Number.parseInt(req.body.virtualServerId);
    const configId = data.serverConfigId ?? existing.serverConfigId;
    const sid = data.virtualServerId ?? existing.virtualServerId;
    const moved = configId !== existing.serverConfigId || sid !== existing.virtualServerId;
    if (moved) {
      // Moving it: they need access to where it goes, too.
      await assertServerAccess(req, prisma, configId, sid);
    }

    // Subflows (#41): the calls stay on this virtual server and never circle; a used subflow stays where its callers are.
    const graph = await loadCallGraph(prisma, configId, sid);
    if (data.flowData !== undefined || moved) assertSubflowCalls(graph, botId, next);
    const callers = isSubflow ? callersOf(moved ? await loadCallGraph(prisma, existing.serverConfigId, existing.virtualServerId) : graph, botId) : [];
    if (moved && callers.length) {
      throw new AppError(409, `This subflow is used by ${callers.map((c) => `'${c.name}'`).join(', ')} and cannot move to another virtual server`, undefined, 'SUBFLOW_IN_USE');
    }
    const logicChanged = data.flowData !== undefined && flowLogicKey(next) !== flowLogicKey(stored);
    if (logicChanged) data.version = existing.version + 1;
    // What runs when this flow runs: the flow itself, or for a subflow each switched-on flow that uses it.
    const enabledCallers = callers.filter((c) => c.enabled);
    const runs = isSubflow ? enabledCallers.length > 0 : existing.enabled && !approvalRevoked;
    if (data.flowData !== undefined && runs) {
      // A running flow that starts deleting for real (itself or through a subflow) is like switching it on: confirmed once.
      const before = deletingNodes(stored, graph);
      if (deletingNodes(next, graph).some((id) => !before.includes(id)) && req.body.confirmDeletes !== true) throw confirmDeletesError();
    }
    // A flow that stays switched on must find every secret it (and every subflow it calls) names where it will run.
    if (runs && (data.flowData !== undefined || moved)) {
      for (const flowData of [next, ...reachableSubflows(graph, calledSubflowIds(next)).map((s) => s.flowData)]) {
        await assertSecretsExist(prisma, configId, sid, flowData);
      }
    }

    const bot = await prisma.botFlow.update({
      where: { id: botId },
      data,
    });
    const versionId = data.flowData === undefined ? null : await recordFlowVersion(
      prisma, await flowVersionsKept(prisma), botId, bot.flowData,
      { createdBy: req.user!.username, source: restore ? 'restore' : 'save', ...(restore && { restoredFrom: restore.versionId }) },
    );

    // Notify bot engine of flow update
    const botEngine = req.app.locals.botEngine;
    if (botEngine) await (approvalRevoked ? botEngine.disableFlow(botId) : botEngine.reloadFlow(botId));

    // A non-admin changed what a subflow does: every approved imported flow using it needs an admin again (his decision 5).
    const revoked = isSubflow && logicChanged && !isAdmin ? callers.filter((c) => c.flowData?.imported && c.approvedAt) : [];
    for (const c of revoked) {
      await prisma.botFlow.update({ where: { id: c.id }, data: { approvedAt: null, approvedBy: null, enabled: false } });
      if (botEngine) await botEngine.disableFlow(c.id);
    }

    res.json({
      id: bot.id, name: bot.name, version: bot.version, versionId,
      ...(approvalRevoked ? { approvalRevoked: true } : {}),
      ...(revoked.length ? { callersApprovalRevoked: revoked.map((c) => c.name) } : {}),
    });
  } catch (err) { next(err); }
}

// --- Version history (#48) ---------------------------------------------------

/** The flow (404 if gone, 403 without access) and, when asked for, one of its versions (404 if pruned or another flow's). */
async function flowAndVersion(req: Request): Promise<{ bot: any; version: any }> {
  const prisma = req.app.locals.prisma;
  const bot = await prisma.botFlow.findUnique({ where: { id: Number.parseInt(String(req.params.botId)) } });
  if (!bot) throw new AppError(404, 'Bot flow not found');
  await assertServerAccess(req, prisma, bot.serverConfigId, bot.virtualServerId);
  if (req.params.versionId === undefined) return { bot, version: null };
  const version = await prisma.botFlowVersion.findUnique({ where: { id: Number.parseInt(String(req.params.versionId)) || 0 } });
  if (!version || version.flowId !== bot.id) throw new AppError(404, 'Version not found');
  return { bot, version };
}

const versionSummary = (v: any) => ({ id: v.id, createdAt: v.createdAt, createdBy: v.createdBy, source: v.source, restoredFrom: v.restoredFrom, note: v.note });

// Newest first, without their flowData.
botRoutes.get('/:botId/versions', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const { bot } = await flowAndVersion(req);
    const { prisma } = req.app.locals;
    const rows = await prisma.botFlowVersion.findMany({ where: { flowId: bot.id }, orderBy: { id: 'desc' } });
    res.json(await withAvatars(prisma, rows.map(versionSummary), (v: any) => ({ name: v.createdBy, at: v.createdAt })));
  } catch (err) { next(err); }
});

botRoutes.get('/:botId/versions/:versionId', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const { version } = await flowAndVersion(req);
    res.json({ ...versionSummary(version), flowData: JSON.parse(version.flowData) });
  } catch (err) { next(err); }
});

// The note can be written after the save (his decision 6), empty clears it.
botRoutes.patch('/:botId/versions/:versionId', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const { version } = await flowAndVersion(req);
    const note = req.body?.note;
    if (typeof note !== 'string' || note.length > FLOW_VERSION_NOTE_MAX) throw new AppError(400, `note must be a text of at most ${FLOW_VERSION_NOTE_MAX} characters`);
    const row = await req.app.locals.prisma.botFlowVersion.update({ where: { id: version.id }, data: { note: note.trim() || null } });
    res.json(versionSummary(row));
  } catch (err) { next(err); }
});

// Puts an older state back as a new version; the newer versions stay.
botRoutes.post('/:botId/versions/:versionId/restore', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const { version } = await flowAndVersion(req);
    req.body = { flowData: JSON.parse(version.flowData), ...(req.body?.confirmDeletes === true && { confirmDeletes: true }) };
    await updateFlow(req, res, next, { versionId: version.id });
  } catch (err) { next(err); }
});

botRoutes.delete('/:botId', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const botId = Number.parseInt(String(req.params.botId));
    const existing = await prisma.botFlow.findUnique({ where: { id: botId } });
    if (!existing) throw new AppError(404, 'Bot flow not found');
    await assertServerAccess(req, prisma, existing.serverConfigId, existing.virtualServerId);
    if (existing.kind === 'subflow') {
      const callers = callersOf(await loadCallGraph(prisma, existing.serverConfigId, existing.virtualServerId), botId);
      if (callers.length) throw new AppError(409, `This subflow is used by ${callers.map((c) => `'${c.name}'`).join(', ')}: remove those calls first`, undefined, 'SUBFLOW_IN_USE');
    }

    // Disable in engine before deleting
    const botEngine = req.app.locals.botEngine;
    if (botEngine) await botEngine.disableFlow(botId);

    await prisma.botFlow.delete({ where: { id: botId } });
    res.status(204).send();
  } catch (err) { next(err); }
});

botRoutes.post('/:botId/enable', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const botId = Number.parseInt(String(req.params.botId));
    const existing = await prisma.botFlow.findUnique({ where: { id: botId } });
    if (!existing) throw new AppError(404, 'Bot flow not found');
    await assertServerAccess(req, prisma, existing.serverConfigId, existing.virtualServerId);

    // An imported flow is someone else's code: only an admin approves it, by switching it on (again after a
    // non-admin changed it). The approval lives in its own columns, never in flowData.
    if (existing.kind === 'subflow') throw new AppError(400, 'A subflow is not switched on: it runs when a flow calls it', undefined, 'SUBFLOW_NOT_ENABLED');
    const imported: ImportedTemplateRef | undefined = JSON.parse(existing.flowData)?.imported;
    const approve = !!imported && !existing.approvedAt;
    if (approve && req.user!.role !== 'admin') {
      throw new AppError(403, 'An imported flow must be approved by an admin: an admin has to enable it', undefined, 'APPROVAL_REQUIRED');
    }
    const flowData = JSON.parse(existing.flowData);
    const graph = await loadCallGraph(prisma, existing.serverConfigId, existing.virtualServerId);
    if (!existing.enabled && deletingNodes(flowData, graph).length && req.body?.confirmDeletes !== true) throw confirmDeletesError();
    // Stays off until every secret it (and every subflow it calls) names exists on its virtual server (an import whose secrets are not assigned yet).
    for (const f of [flowData, ...reachableSubflows(graph, calledSubflowIds(flowData)).map((sub) => sub.flowData)]) {
      await assertSecretsExist(prisma, existing.serverConfigId, existing.virtualServerId, f);
    }
    // An imported subflow it calls runs only once an admin approved it (his decision 8).
    const unapproved = reachableSubflows(graph, calledSubflowIds(flowData)).filter((sub) => sub.flowData?.imported && !sub.approvedAt);
    if (unapproved.length) {
      const names = unapproved.map((sub) => sub.name).join(', ');
      throw new AppError(409, `These imported subflows need an admin's approval first: ${names}`, names, 'SUBFLOW_NOT_APPROVED');
    }
    await prisma.botFlow.update({ where: { id: botId }, data: { enabled: true, ...(approve ? { approvedAt: new Date(), approvedBy: req.user!.username } : {}) } });

    // Enable in bot engine
    const botEngine = req.app.locals.botEngine;
    if (botEngine) await botEngine.enableFlow(botId);

    res.json({ enabled: true });
  } catch (err) { next(err); }
});

// An imported subflow is never switched on, so an admin approves it here (his decision 8); app.ts lists no
// permission for this route, so only admins reach it. A flow is still approved by switching it on.
botRoutes.post('/:botId/approve', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const botId = Number.parseInt(String(req.params.botId));
    const existing = await prisma.botFlow.findUnique({ where: { id: botId } });
    if (!existing) throw new AppError(404, 'Bot flow not found');
    await assertServerAccess(req, prisma, existing.serverConfigId, existing.virtualServerId);
    if (existing.kind !== 'subflow') throw new AppError(400, 'A flow is approved by switching it on', undefined, 'APPROVE_SUBFLOWS_ONLY');
    if (!isImported(existing.flowData)) throw new AppError(400, 'Only an imported subflow needs an approval', undefined, 'APPROVE_SUBFLOWS_ONLY');
    const approved = await prisma.botFlow.update({ where: { id: botId }, data: { approvedAt: new Date(), approvedBy: req.user!.username } });
    res.json({ approvedAt: approved.approvedAt, approvedBy: approved.approvedBy });
  } catch (err) { next(err); }
});

botRoutes.post('/:botId/disable', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const botId = Number.parseInt(String(req.params.botId));
    const existing = await prisma.botFlow.findUnique({ where: { id: botId } });
    if (!existing) throw new AppError(404, 'Bot flow not found');
    await assertServerAccess(req, prisma, existing.serverConfigId, existing.virtualServerId);

    await prisma.botFlow.update({ where: { id: botId }, data: { enabled: false } });

    // Disable in bot engine
    const botEngine = req.app.locals.botEngine;
    if (botEngine) await botEngine.disableFlow(botId);

    res.json({ enabled: false });
  } catch (err) { next(err); }
});

botRoutes.get('/:botId/executions', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const flowId = Number.parseInt(String(req.params.botId));
    const flow = await prisma.botFlow.findUnique({ where: { id: flowId } });
    if (!flow) throw new AppError(404, 'Bot flow not found');
    await assertServerAccess(req, prisma, flow.serverConfigId, flow.virtualServerId);

    const executions = await prisma.botExecution.findMany({
      where: { flowId },
      orderBy: { startedAt: 'desc' },
      take: 50,
      // A waiting execution's variables (stored WebQuery results, HTTP answers) can be large; the list shows none of them.
      omit: { state: true, createdChannels: true },
    });
    res.json(executions);
  } catch (err) { next(err); }
});

botRoutes.get('/:botId/metrics', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const { bot } = await flowAndVersion(req);
    res.json(await flowMetrics(req.app.locals.prisma, bot.id));
  } catch (err) { next(err); }
});

botRoutes.get('/:botId/executions/:execId/logs', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const flowId = Number.parseInt(String(req.params.botId));
    const flow = await prisma.botFlow.findUnique({ where: { id: flowId } });
    if (!flow) throw new AppError(404, 'Bot flow not found');
    await assertServerAccess(req, prisma, flow.serverConfigId, flow.virtualServerId);

    const logs = await prisma.botExecutionLog.findMany({
      // flowId too: the access check above is for this flow, so another flow's execution must not be readable through it.
      where: { executionId: Number.parseInt(String(req.params.execId)), execution: { flowId } },
      orderBy: { timestamp: 'asc' },
    });
    res.json(logs);
  } catch (err) { next(err); }
});

/** The flow of an execution route, once the caller may reach it, and the engine that runs it. */
async function flowAndEngine(req: Request): Promise<{ flowId: number; execId: number; engine: BotEngine }> {
  const { bot } = await flowAndVersion(req);
  const engine = req.app.locals.botEngine as BotEngine | undefined;
  if (!engine) throw new AppError(503, 'Bot engine not running');
  return { flowId: bot.id, execId: Number.parseInt(String(req.params.execId)) || 0, engine };
}

// Cancels an execution that has not ended (#701): nothing new starts, a TeamSpeak command already sent is not taken back.
botRoutes.post('/:botId/executions/:execId/cancel', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const { flowId, execId, engine } = await flowAndEngine(req);
    await engine.cancelExecution(flowId, execId, req.user!.username);
    res.json({ status: 'cancelled' });
  } catch (err) { next(err); }
});

// Runs the flow again from its start with the trigger data of an execution that did not get to its end (#701).
// A webhook's signature is not asked for again: a person with the right to edit the flow starts it.
botRoutes.post('/:botId/executions/:execId/rerun', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const { flowId, execId, engine } = await flowAndEngine(req);
    await engine.rerunExecution(flowId, execId, req.user!.username);
    res.status(202).json({ rerunOf: execId });
  } catch (err) { next(err); }
});

// Flow test: what the flow would do with a sample event, nothing changed (see BotEngine.testFlow).
// The editor sends its current, possibly unsaved graph as `flowData`; without it the stored one runs.
// Template export: the flow as a shareable file, secrets emptied, server ids
// turned into inputs. The client lets the user adjust name/version before saving.
botRoutes.get('/:botId/export', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const bot = await prisma.botFlow.findUnique({ where: { id: Number.parseInt(String(req.params.botId)) } });
    if (!bot) throw new AppError(404, 'Bot flow not found');
    await assertServerAccess(req, prisma, bot.serverConfigId, bot.virtualServerId);
    const { template, warnings } = await flowAsTemplate(prisma, bot);
    res.json({ template, warnings });
  } catch (err) { next(err); }
});

/**
 * A flow as its template file (export, duplicate, the template library): secrets emptied, server ids as inputs, and
 * every subflow the flow reaches along in the file (each once), named sf1, sf2 ... there. `prepare` may change each
 * graph before.
 */
export async function flowAsTemplate(prisma: any, bot: { flowData: string; name: string; description: string | null; kind: string; serverConfigId: number; virtualServerId: number }, prepare?: (flowData: any) => void) {
  const flowData = JSON.parse(bot.flowData);
  const imported: ImportedTemplateRef | undefined = flowData?.imported;
  const graph = await loadCallGraph(prisma, bot.serverConfigId, bot.virtualServerId);
  const subflows = reachableSubflows(graph, calledSubflowIds(flowData));
  if (prepare) for (const graphData of [flowData, ...subflows.map((s) => s.flowData)]) prepare(graphData);
  const meta = { id: imported?.id, version: imported?.version, name: bot.name, description: bot.description ?? undefined, ...(bot.kind === 'subflow' ? { kind: 'subflow' as const } : {}) };
  return { flowData, subflows, ...flowToTemplate(flowData, meta, subflows) };
}

type TemplateFlow = { nodes: FlowTemplateNode[]; edges: FlowTemplateEdge[] };

/**
 * Creates a flow and its subflows from a template (import and duplicate): always new subflows (never an existing
 * one, R16), always disabled, all of it or nothing. The subflows are created first, so the Call nodes can be given
 * their ids in place of the template's refs (sf1, sf2 ...).
 */
export async function createFlowWithSubflows(prisma: any, o: {
  flowData: TemplateFlow; subflows: { ref: string; name: string; description?: string; flow: TemplateFlow }[];
  name: string; description: string | null; kind: 'flow' | 'subflow'; serverConfigId: number; virtualServerId: number;
  createdBy: string | null; source: 'import' | 'duplicate'; strictVariables?: boolean;
}): Promise<{ bot: any; createdSubflows: { id: number; name: string }[] }> {
  const keep = await flowVersionsKept(prisma);
  return prisma.$transaction(async (tx: any) => {
    const ids = new Map<string, number>();
    for (const sub of o.subflows) {
      const row = await tx.botFlow.create({ data: { name: sub.name.slice(0, 100), description: sub.description ?? null, serverConfigId: o.serverConfigId, virtualServerId: o.virtualServerId, kind: 'subflow', enabled: false, flowData: '{}' } });
      ids.set(sub.ref, row.id);
    }
    const withIds = <T extends TemplateFlow>(f: T): T => ({
      ...f, nodes: f.nodes.map((n) => (n.type === 'subflow_call' ? { ...n, config: { ...n.config, subflowId: ids.get(String(n.config.subflowId)) ?? 0 } } : n)),
    });
    for (const sub of o.subflows) await tx.botFlow.update({ where: { id: ids.get(sub.ref)! }, data: { flowData: JSON.stringify(withIds(sub.flow)) } });
    const created = await tx.botFlow.create({
      data: { name: o.name, description: o.description, serverConfigId: o.serverConfigId, virtualServerId: o.virtualServerId, kind: o.kind, enabled: false, strictVariables: o.strictVariables, flowData: JSON.stringify(withIds(o.flowData)) },
    });
    const by = { createdBy: o.createdBy, source: o.source };
    for (const id of [...ids.values(), created.id]) {
      const row = await tx.botFlow.findUnique({ where: { id }, select: { flowData: true } });
      await recordFlowVersion(tx, keep, id, row.flowData, by);
    }
    return { bot: created, createdSubflows: o.subflows.map((sub) => ({ id: ids.get(sub.ref)!, name: sub.name })) };
  });
}

/** Secrets the flows name that their virtual server does not have (yet). */
async function unassignedSecrets(prisma: any, configId: number, sid: number, flows: unknown[]): Promise<string[]> {
  const out = new Set<string>();
  for (const f of flows) for (const n of await missingSecrets(prisma, configId, sid, f)) out.add(n);
  return [...out];
}

/**
 * Duplicate (#545): a new, disabled copy of a flow and the subflows it calls, on the same or another virtual server,
 * built like an export followed by an import (no file in between). Another virtual server is admin only, like an
 * import; the same one needs bots.manage. Server object ids come from `values` (the same inputs the import asks for).
 */
botRoutes.post('/:botId/duplicate', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const source = await prisma.botFlow.findUnique({ where: { id: Number.parseInt(String(req.params.botId)) } });
    if (!source) throw new AppError(404, 'Bot flow not found');
    await assertServerAccess(req, prisma, source.serverConfigId, source.virtualServerId);

    const { values = {}, name, secretMap = {}, serverConfigId, virtualServerId } = req.body ?? {};
    const configId = serverConfigId === undefined ? source.serverConfigId : Number.parseInt(serverConfigId);
    const sid = virtualServerId === undefined ? source.virtualServerId : Number.parseInt(virtualServerId);
    if (!Number.isInteger(configId) || !Number.isInteger(sid) || sid < 1) throw new AppError(400, 'A valid serverConfigId and virtualServerId are required');
    if (typeof name !== 'string' || !name.trim()) throw new AppError(400, 'A name is required');
    if (typeof values !== 'object' || values === null || Array.isArray(values) || Object.values(values).some((v) => typeof v !== 'string')) {
      throw new AppError(400, 'values must map input keys to texts');
    }
    if (typeof secretMap !== 'object' || secretMap === null || Array.isArray(secretMap)
      || Object.entries(secretMap).some(([k, v]) => !SECRET_NAME_PATTERN.test(k) || typeof v !== 'string' || !SECRET_NAME_PATTERN.test(v))) {
      throw new AppError(400, 'secretMap must map secret names to secret names');
    }
    const sameServer = configId === source.serverConfigId && sid === source.virtualServerId;
    if (!sameServer && req.user!.role !== 'admin') throw new AppError(403, 'Only an admin copies a flow to another virtual server', undefined, 'DUPLICATE_ADMIN_ONLY');
    if (!(await prisma.tsServerConfig.findUnique({ where: { id: configId } }))) throw new AppError(400, `Server config ${configId} does not exist`);
    await assertServerAccess(req, prisma, configId, sid);

    // The same file an export would give (secrets emptied, server ids as inputs), with every subflow it reaches.
    const { flowData: sourceData, subflows: sourceSubflows, template } = await flowAsTemplate(prisma, source);
    const { flowData: copyFlow, subflows: copySubs, missing, invalid } = templateToFlowData(template, values);
    if (missing.length) return res.status(400).json({ error: 'Required inputs are empty', details: missing });
    if (invalid.length) return res.status(400).json({ error: 'These inputs need the id of a server object', details: invalid });
    // Another virtual server: marked imported like an import (an admin approves it by switching it on). The same one:
    // each copy keeps the import mark its original has, never the approval (that lives in its own columns).
    const markOf = (original: any, made: TemplateFlow & { imported?: unknown }): TemplateFlow => {
      if (!sameServer) return made;
      const { imported: _made, ...rest } = made;
      return original?.imported ? { ...rest, imported: original.imported } as TemplateFlow : rest;
    };
    const flowData = markOf(sourceData, renameFlowSecrets(copyFlow, secretMap as Record<string, string>));
    const subflows = copySubs.map((sub, i) => ({ ...sub, flow: markOf(sourceSubflows[i].flowData, renameFlowSecrets(sub.flow, secretMap as Record<string, string>)) }));
    for (const f of [flowData, ...subflows.map((sub) => sub.flow)]) assertSecretFields(f);

    const { bot, createdSubflows } = await createFlowWithSubflows(prisma, {
      flowData, subflows, name: name.trim().slice(0, 100), description: source.description ?? null, kind: source.kind === 'subflow' ? 'subflow' : 'flow',
      serverConfigId: configId, virtualServerId: sid, createdBy: req.user?.username ?? null, source: 'duplicate', strictVariables: source.strictVariables,
    });
    const flows = [flowData, ...subflows.map((sub) => sub.flow)];
    // Global variables are per virtual server; a flow may create one on its first write, so a missing one is only a hint.
    const globals = new Set<string>();
    for (const f of flows) for (const n of globalVariableUses(JSON.stringify(f)).names) globals.add(n);
    const existing = globals.size
      ? new Set((await prisma.globalVariable.findMany({ where: { serverConfigId: configId, virtualServerId: sid, name: { in: [...globals] } }, select: { name: true } })).map((g: { name: string }) => g.name))
      : new Set<string>();
    res.status(201).json({
      id: bot.id, name: bot.name, subflows: createdSubflows, secrets: template.secrets,
      missingSecrets: await unassignedSecrets(prisma, configId, sid, flows),
      missingGlobals: [...globals].filter((g) => !existing.has(g)),
      warnings: flowTemplateWarnings(templateNodes({ flow: flowData, subflows }), template.inputs.flatMap((i) => i.targets)),
    });
  } catch (err) { next(err); }
});

/** The checked file and target server of an import request; null when a 400 with the file's errors was sent. */
async function readImportRequest(req: Request, res: Response): Promise<{ template: FlowTemplateFile; configId: number; sid: number } | null> {
  const { file, serverConfigId, virtualServerId } = req.body ?? {};
  if (typeof file !== 'string') throw new AppError(400, 'file must be the template file content');
  const check = parseFlowTemplate(file);
  if (!check.ok) { res.status(400).json({ error: 'The template file is not valid', details: check.errors }); return null; }
  const configId = Number.parseInt(serverConfigId);
  if (Number.isNaN(configId)) throw new AppError(400, 'A valid serverConfigId is required');
  if (!(await req.app.locals.prisma.tsServerConfig.findUnique({ where: { id: configId } }))) throw new AppError(400, `Server config ${configId} does not exist`);
  return { template: check.template, configId, sid: Number.parseInt(virtualServerId) || 1 };
}

// Before an import: flows on this server that came from an earlier version of the same
// template, each compared with the file (old version -> new, local flow -> new). Changes nothing.
botRoutes.post('/import/preview', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const request = await readImportRequest(req, res);
    if (!request) return;
    const { template, configId, sid } = request;
    const graph = await loadCallGraph(prisma, configId, sid);
    // A subflow imported along with a flow is compared as part of that flow, not on its own.
    const flows = (await prisma.botFlow.findMany({ where: { serverConfigId: configId, virtualServerId: sid }, orderBy: { id: 'asc' } }))
      .filter((f: { kind: string; flowData: string }) => f.kind !== 'subflow' || !JSON.parse(f.flowData)?.imported?.subflow);
    const stored = await prisma.importedTemplate.findMany({ where: { templateId: template.id } });
    const updates: FlowTemplateUpdate[] = [];
    for (const flow of flows) {
      let flowData: any;
      try { flowData = JSON.parse(flow.flowData); } catch { continue; }
      const ref: ImportedTemplateRef | undefined = flowData?.imported;
      if (ref?.id !== template.id) continue;
      const row = stored.find((s: { version: string }) => s.version === ref.version);
      const previous = row ? parseFlowTemplate(row.file) : null;
      // Its imported subflows' nodes as the file names them (<ref>/<node id>), so their inputs and changes count too.
      const subs = reachableSubflows(graph, calledSubflowIds(flowData)).filter((sub) => typeof sub.flowData?.imported?.subflow === 'string');
      const nodes = templateNodes({ flow: { nodes: flowData.nodes ?? [] }, subflows: subs.map((sub) => ({ ref: sub.flowData.imported.subflow, name: sub.name, flow: { nodes: sub.flowData.nodes ?? [] } })) });
      updates.push(flowTemplateUpdate(template, { id: flow.id, name: flow.name, enabled: flow.enabled, flowData: { ...flowData, nodes } }, previous?.ok ? previous.template : null));
    }
    res.json({ updates });
  } catch (err) { next(err); }
});

// Template import: always a NEW flow, always disabled (an update too: the installed flow stays as it is).
// Admin only (app.ts lists no permission for it).
botRoutes.post('/import', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const { values = {}, name, secretMap = {} } = req.body ?? {};
    if (typeof values !== 'object' || values === null || Array.isArray(values) || Object.values(values).some((v) => typeof v !== 'string')) {
      throw new AppError(400, 'values must map input keys to texts');
    }
    // Each secret the file names -> the secret of the target virtual server it stands for (his decision 4).
    if (typeof secretMap !== 'object' || secretMap === null || Array.isArray(secretMap)
      || Object.entries(secretMap).some(([k, v]) => !SECRET_NAME_PATTERN.test(k) || typeof v !== 'string' || !SECRET_NAME_PATTERN.test(v))) {
      throw new AppError(400, 'secretMap must map secret names to secret names');
    }
    const request = await readImportRequest(req, res);
    if (!request) return;
    const { template, configId: parsedConfigId, sid: parsedSid } = request;

    const { flowData: fileFlow, subflows: fileSubflows, missing, invalid } = templateToFlowData(template, values);
    const flowData = renameFlowSecrets(fileFlow, secretMap as Record<string, string>);
    const subflows = fileSubflows.map((sub) => ({ ...sub, flow: renameFlowSecrets(sub.flow, secretMap as Record<string, string>) }));
    for (const f of [flowData, ...subflows.map((sub) => sub.flow)]) assertSecretFields(f);
    if (missing.length) return res.status(400).json({ error: 'Required inputs are empty', details: missing });
    if (invalid.length) return res.status(400).json({ error: 'These inputs need the id of a server object', details: invalid });
    const flowName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 100) : template.name;
    const { bot, createdSubflows } = await createFlowWithSubflows(prisma, {
      flowData, subflows, name: flowName, description: template.description ?? null, kind: template.kind === 'subflow' ? 'subflow' : 'flow',
      serverConfigId: parsedConfigId, virtualServerId: parsedSid, createdBy: req.user?.username ?? null, source: 'import',
    });
    // Kept so the next version of this template can be compared with it.
    const kept = { name: template.name, file: JSON.stringify(template), importedBy: req.user?.username ?? null, importedAt: new Date() };
    await prisma.importedTemplate.upsert({
      where: { templateId_version: { templateId: template.id, version: template.version } },
      create: { templateId: template.id, version: template.version, ...kept },
      update: kept,
    });
    res.status(201).json({
      id: bot.id, name: bot.name, subflows: createdSubflows, secrets: template.secrets,
      missingSecrets: await unassignedSecrets(prisma, parsedConfigId, parsedSid, [flowData, ...subflows.map((sub) => sub.flow)]),
      warnings: flowTemplateWarnings(templateNodes({ flow: flowData, subflows }), template.inputs.flatMap((i) => i.targets)),
    });
  } catch (err) { next(err); }
});

botRoutes.post('/:botId/test',requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const flow = await prisma.botFlow.findUnique({ where: { id: Number.parseInt(String(req.params.botId)) } });
    if (!flow) throw new AppError(404, 'Bot flow not found');
    await assertServerAccess(req, prisma, flow.serverConfigId, flow.virtualServerId);
    const engine = req.app.locals.botEngine;
    if (!engine) throw new AppError(503, 'Bot engine not running');

    const { flowData, triggerNodeId, event = {}, forceBranches = {}, strictVariables = flow.strictVariables } = req.body ?? {};
    if (typeof strictVariables !== 'boolean') throw new AppError(400, 'strictVariables must be true or false');
    const isObject = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v);
    if (flowData !== undefined) {
      if (!isObject(flowData) || !Array.isArray(flowData.nodes) || !Array.isArray(flowData.edges)) throw new AppError(400, 'flowData needs nodes and edges');
      if (Buffer.byteLength(JSON.stringify(flowData)) > FLOW_TEST_MAX_FLOW_BYTES) throw new AppError(413, 'flowData is too large to test');
      assertSecretFields(flowData);
    }
    if (!isObject(event) || Object.values(event).some((v) => typeof v !== 'string')) throw new AppError(400, 'event must be an object of strings');
    if (!isObject(forceBranches) || Object.values(forceBranches).some((v) => typeof v !== 'boolean' && !(typeof v === 'string' && /^(case_([1-9]|10)|else)$/.test(v))) || Object.keys(forceBranches).length > FLOW_TEST_MAX_FORCED) {
      throw new AppError(400, `forceBranches must map at most ${FLOW_TEST_MAX_FORCED} condition node ids to true or false (switch nodes: case_1..case_10 or else)`);
    }

    res.json(await engine.testFlow({ ...flow, strictVariables }, flowData ?? JSON.parse(flow.flowData), triggerNodeId, event, forceBranches));
  } catch (err) { next(err); }
});
