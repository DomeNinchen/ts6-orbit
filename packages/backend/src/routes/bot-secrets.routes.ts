import { Router, Request, Response } from 'express';
import { flowSecretUsage, normalizeSecretHost, SECRET_NAME_PATTERN, type BotSecretInfo } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { requirePermission } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { targetIds } from '../utils/protected-groups.js';
import { decrypt, encrypt } from '../utils/crypto.js';
import { parseAllowedHosts } from '../utils/bot-secrets.js';
import { withAvatars } from '../utils/user-avatar.js';

// Secrets of one virtual server that bot flows send out as {{secret.name}}: list, create, replace,
// delete. The value is written encrypted and never read back: no answer carries it. The request
// field is called `secret` so the change log masks it by name. Own right `secrets.manage`, admin-only by default.
export const botSecretRoutes: Router = Router({ mergeParams: true });

const VALUE_MAX = 16 * 1024;
const DESCRIPTION_MAX = 500;
const HOSTS_MAX = 20;

function scope(req: Request) {
  return {
    prisma: req.app.locals.prisma as PrismaClient,
    serverConfigId: Number.parseInt(String(req.params.configId)),
    virtualServerId: Number.parseInt(String(req.params.sid)),
  };
}

function secretValue(v: unknown): string {
  if (typeof v !== 'string' || v === '') throw new AppError(400, 'secret must be a non-empty text', undefined, 'SECRET_VALUE');
  if (v.length > VALUE_MAX) throw new AppError(400, `secret is longer than ${VALUE_MAX} characters`, undefined, 'SECRET_VALUE');
  return v;
}

/** The allowed hosts as stored (comma-separated, normalized); at least one, because a secret without one could go anywhere. */
function allowedHosts(v: unknown): string {
  const entries = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,\s]+/) : null;
  if (!entries || entries.some((e) => typeof e !== 'string')) throw new AppError(400, 'allowedHosts must be a list of host names', undefined, 'SECRET_HOSTS');
  const hosts: string[] = [];
  for (const e of (entries as string[]).filter((x) => x.trim())) {
    const h = normalizeSecretHost(e);
    if (!h) throw new AppError(400, `"${e}" is not a host name (for example discord.com)`, undefined, 'SECRET_HOSTS');
    if (!hosts.includes(h)) hosts.push(h);
  }
  if (!hosts.length) throw new AppError(400, 'Name at least one host the secret may be sent to', undefined, 'SECRET_HOSTS');
  if (hosts.length > HOSTS_MAX) throw new AppError(400, `At most ${HOSTS_MAX} hosts`, undefined, 'SECRET_HOSTS');
  return hosts.join(',');
}

function description(v: unknown): string | null {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || v.length > DESCRIPTION_MAX) throw new AppError(400, `description must be text of at most ${DESCRIPTION_MAX} characters`);
  return v;
}

async function secretOf(req: Request) {
  const { prisma, serverConfigId, virtualServerId } = scope(req);
  const [id] = targetIds([req.params.id], 'id');
  const row = await prisma.botSecret.findFirst({ where: { id, serverConfigId, virtualServerId } });
  if (!row) throw new AppError(404, 'Secret not found', undefined, 'SECRET_NOT_FOUND');
  return row;
}

botSecretRoutes.get('/', requirePermission('secrets.manage'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, serverConfigId, virtualServerId } = scope(req);
    const [rows, flows] = await Promise.all([
      prisma.botSecret.findMany({ where: { serverConfigId, virtualServerId }, orderBy: { name: 'asc' } }),
      prisma.botFlow.findMany({ where: { serverConfigId, virtualServerId }, select: { id: true, name: true, flowData: true }, orderBy: { id: 'asc' } }),
    ]);
    const uses = flows.map((f) => {
      let names: string[] = [];
      try { names = flowSecretUsage(JSON.parse(f.flowData)).names; } catch { /* unreadable flowData names nothing */ }
      return { flow: { id: f.id, name: f.name }, names };
    });
    const body: BotSecretInfo[] = rows.map((r) => {
      let unreadable = false;
      try { decrypt(r.value); } catch { unreadable = true; }
      return {
        id: r.id, name: r.name, allowedHosts: parseAllowedHosts(r.allowedHosts), description: r.description,
        updatedAt: r.updatedAt.toISOString(), updatedBy: r.updatedBy, unreadable,
        usedBy: uses.filter((u) => u.names.includes(r.name)).map((u) => u.flow),
      };
    });
    res.json(await withAvatars(prisma, body, (s) => ({ name: s.updatedBy, at: s.updatedAt })));
  } catch (err) { next(err); }
});

botSecretRoutes.post('/', requirePermission('secrets.manage'), async (req: Request, res: Response, next) => {
  try {
    const { prisma, serverConfigId, virtualServerId } = scope(req);
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!SECRET_NAME_PATTERN.test(name)) throw new AppError(400, 'Name: letters, digits, _ and - only (at most 100)', undefined, 'SECRET_NAME');
    const data = {
      value: encrypt(secretValue(req.body?.secret)),
      allowedHosts: allowedHosts(req.body?.allowedHosts),
      description: description(req.body?.description),
    };
    if (await prisma.botSecret.findFirst({ where: { serverConfigId, virtualServerId, name } })) {
      throw new AppError(409, 'A secret with this name exists', undefined, 'SECRET_EXISTS');
    }
    const row = await prisma.botSecret.create({ data: { serverConfigId, virtualServerId, name, ...data, updatedBy: req.user?.username ?? null } });
    res.status(201).json({ id: row.id });
  } catch (err) { next(err); }
});

// Replace the value and/or change hosts and description; the name stays (flows refer to it).
botSecretRoutes.put('/:id', requirePermission('secrets.manage'), async (req: Request, res: Response, next) => {
  try {
    const { prisma } = scope(req);
    const row = await secretOf(req);
    const data: { value?: string; allowedHosts?: string; description?: string | null } = {};
    if (req.body?.secret !== undefined && req.body.secret !== '') data.value = encrypt(secretValue(req.body.secret));
    if (req.body?.allowedHosts !== undefined) data.allowedHosts = allowedHosts(req.body.allowedHosts);
    if (req.body?.description !== undefined) data.description = description(req.body.description);
    await prisma.botSecret.update({ where: { id: row.id }, data: { ...data, updatedBy: req.user?.username ?? null } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Flows that still name it fail at that node from now on (and cannot be switched on again until it exists).
botSecretRoutes.delete('/:id', requirePermission('secrets.manage'), async (req: Request, res: Response, next) => {
  try {
    const { prisma } = scope(req);
    const row = await secretOf(req);
    await prisma.botSecret.delete({ where: { id: row.id } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});
