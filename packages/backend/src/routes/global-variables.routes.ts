import { Router, Request, Response } from 'express';
import { VARIABLE_TYPES, asVariableType, normalizeVariableValue, type GlobalVariableList, type VariableType } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { requirePermission } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { targetIds } from '../utils/protected-groups.js';
import { globalVariableLockKey, withVariableLock } from '../bot-engine/context.js';
import { globalVariableUses } from '../utils/global-variable-uses.js';

// Global flow variables of one virtual server ({{global.name}}): see, create, change, delete.
// The same right as the flows that use them (his decision 2): bots.manage, admin always.
export const globalVariableRoutes: Router = Router({ mergeParams: true });

export const GLOBAL_VARIABLE_NAME = /^[\w-]{1,100}$/;
const VALUE_MAX = 64 * 1024;
const DESCRIPTION_MAX = 500;

function scope(req: Request) {
  return {
    prisma: req.app.locals.prisma as PrismaClient,
    serverConfigId: Number.parseInt(String(req.params.configId)),
    virtualServerId: Number.parseInt(String(req.params.sid)),
  };
}

function text(v: unknown, field: string, max: number): string {
  if (typeof v !== 'string') throw new AppError(400, `${field} must be text`);
  if (v.length > max) throw new AppError(400, `${field} is longer than ${max} characters`);
  return v;
}

function description(v: unknown): string | null {
  if (v == null || v === '') return null;
  return text(v, 'description', DESCRIPTION_MAX);
}

function variableType(v: unknown): VariableType {
  if (!(VARIABLE_TYPES as readonly unknown[]).includes(v)) throw new AppError(400, `type must be one of ${VARIABLE_TYPES.join(', ')}`);
  return v as VariableType;
}

/** The value as stored for its type, or a 400 that says why it does not fit. */
function typedValue(value: string, type: VariableType): string {
  const r = normalizeVariableValue(value, type);
  if (!r.ok) throw new AppError(400, `Value: ${r.error}`, undefined, 'GLOBAL_VARIABLE_TYPE');
  return r.value;
}

async function variableOf(req: Request) {
  const { prisma, serverConfigId, virtualServerId } = scope(req);
  const [id] = targetIds([req.params.id], 'id');
  const row = await prisma.globalVariable.findFirst({ where: { id, serverConfigId, virtualServerId } });
  if (!row) throw new AppError(404, 'Global variable not found', undefined, 'GLOBAL_VARIABLE_NOT_FOUND');
  return row;
}

globalVariableRoutes.get('/', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, serverConfigId, virtualServerId } = scope(req);
    const [rows, flows] = await Promise.all([
      prisma.globalVariable.findMany({ where: { serverConfigId, virtualServerId }, orderBy: { name: 'asc' } }),
      prisma.botFlow.findMany({ where: { serverConfigId, virtualServerId }, select: { id: true, name: true, flowData: true }, orderBy: { id: 'asc' } }),
    ]);
    const uses = flows.map((f) => ({ flow: { id: f.id, name: f.name }, ...globalVariableUses(f.flowData) }));
    const body: GlobalVariableList = {
      variables: rows.map((r) => ({
        id: r.id, name: r.name, value: r.value, type: asVariableType(r.type), description: r.description, updatedAt: r.updatedAt.toISOString(),
        usedBy: uses.filter((u) => u.names.has(r.name)).map((u) => u.flow),
      })),
      dynamicNameFlows: uses.filter((u) => u.dynamic).map((u) => u.flow),
    };
    res.json(body);
  } catch (err) { next(err); }
});

globalVariableRoutes.post('/', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, serverConfigId, virtualServerId } = scope(req);
    const name = text(req.body?.name, 'name', 100).trim();
    if (!GLOBAL_VARIABLE_NAME.test(name)) throw new AppError(400, 'Name: letters, digits, _ and - only', undefined, 'GLOBAL_VARIABLE_NAME');
    const type = req.body?.type == null ? 'text' : variableType(req.body.type);
    // An empty value is allowed for every type: "not set yet" (a flow reads it as empty).
    const raw = req.body?.value == null ? '' : text(req.body.value, 'value', VALUE_MAX);
    const value = raw === '' ? '' : typedValue(raw, type);
    const exists = await prisma.globalVariable.findFirst({ where: { serverConfigId, virtualServerId, name } });
    if (exists) throw new AppError(409, 'A global variable with this name exists', undefined, 'GLOBAL_VARIABLE_EXISTS');
    const row = await prisma.globalVariable.create({ data: { serverConfigId, virtualServerId, name, value, type, description: description(req.body?.description) } });
    res.status(201).json({ id: row.id });
  } catch (err) { next(err); }
});

globalVariableRoutes.put('/:id', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, serverConfigId, virtualServerId } = scope(req);
    const row = await variableOf(req);
    const data: { value?: string; type?: VariableType; description?: string | null } = {};
    if (req.body?.type !== undefined) data.type = variableType(req.body.type);
    if (req.body?.description !== undefined) data.description = description(req.body.description);
    const raw = req.body?.value !== undefined ? text(req.body.value, 'value', VALUE_MAX) : undefined;
    // In line with flows counting it up at the same moment, so neither write is lost.
    await withVariableLock(globalVariableLockKey(serverConfigId, virtualServerId, row.name), async () => {
      // The value read inside the lock: a type change checks the value as it is now.
      const current = await prisma.globalVariable.findFirst({ where: { id: row.id } });
      const value = raw ?? current?.value ?? '';
      const type = data.type ?? asVariableType(current?.type);
      if (value !== '') data.value = typedValue(value, type);
      else if (raw !== undefined) data.value = '';
      await prisma.globalVariable.update({ where: { id: row.id }, data });
    });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

globalVariableRoutes.delete('/:id', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, serverConfigId, virtualServerId } = scope(req);
    const row = await variableOf(req);
    await withVariableLock(globalVariableLockKey(serverConfigId, virtualServerId, row.name), () =>
      prisma.globalVariable.delete({ where: { id: row.id } }));
    res.json({ ok: true });
  } catch (err) { next(err); }
});
