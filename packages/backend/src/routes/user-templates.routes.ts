import { Router, Request, Response } from 'express';
import { requirePermission, requireRole } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { assertServerAccess, flowAsTemplate } from './bots.routes.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { withAvatars } from '../utils/user-avatar.js';
import { objectTemplate } from '../utils/server-template.js';
import { readSnapshot } from '../utils/ts-snapshot.js';
import { bulkIds, sendBulk } from '../utils/bulk.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { checkFlowTemplate, LIBRARY_PATHS, parseFlowTemplate, stripFlowSecrets, templateNodes, type BulkOutcome, type FlowTemplateFile, type LibrarySaveRequest, type SnapshotObjectKind } from '@ts6/common';

/**
 * The template library: flows (#556), server groups, channel groups and channels (#714; at the end) saved once for the
 * whole instance, independent of the original and its server. The music bots' part is in music-bots.routes.ts.
 * Saving a flow needs bots.manage (like an export) and is built here from the flow, never sent by the client, so the secrets
 * are always emptied. Deploying is the existing POST /api/bots/import with the stored file (admin only).
 * Taking a file into the library is admin only too (like an import). Only the creator or an admin replaces or deletes.
 */
export const userTemplateRoutes: Router = Router();

const LIST_FIELDS = { id: true, name: true, description: true, version: true, createdById: true, createdByName: true, createdAt: true, updatedAt: true } as const;

/** An entry of the library, or 404. */
async function entry(req: Request, raw: unknown, kind = 'flow') {
  const id = Number(raw);
  const row = Number.isInteger(id) ? await req.app.locals.prisma.userTemplate.findUnique({ where: { id } }) : null;
  if (!row || row.kind !== kind) throw new AppError(404, 'Template not found');
  return row;
}

async function ownEntry(req: Request, raw: unknown, kind?: string) {
  const row = await entry(req, raw, kind);
  if (req.user!.role !== 'admin' && row.createdById !== req.user!.id) throw new AppError(403, 'Only its creator or an admin may change this template');
  return row;
}

/** Next minor version (1.2.3 -> 1.3.0), so a deploy of the replaced entry shows as an update of earlier deploys. */
export const nextMinor = (v: string) => {
  const [major, minor] = v.split(/[.+-]/).map((n) => Number.parseInt(n) || 0);
  return `${major}.${minor + 1}.0`;
};

/** Stores a checked file, as a new entry or in place of `replace`. Secrets are emptied once more on the way in. */
async function store(req: Request, template: FlowTemplateFile, replace?: { id: number; file: string }) {
  for (const t of stripFlowSecrets(templateNodes(template))) {
    if (!template.secrets.some((s) => s.node === t.node && s.field === t.field)) template.secrets.push(t);
  }
  if (replace) {
    const old = JSON.parse(replace.file) as FlowTemplateFile;
    template.id = old.id;
    template.version = nextMinor(old.version);
  }
  const check = checkFlowTemplate(template);
  if (!check.ok) throw new AppError(400, check.errors.join(' '));
  const data = { name: template.name, description: template.description ?? null, version: template.version, file: JSON.stringify(template) };
  const prisma = req.app.locals.prisma;
  return replace
    ? prisma.userTemplate.update({ where: { id: replace.id }, data, select: LIST_FIELDS })
    : prisma.userTemplate.create({ data: { ...data, kind: 'flow', createdById: req.user!.id, createdByName: req.user!.username }, select: LIST_FIELDS });
}

/** List, read and delete work the same for every kind; `may` are the permissions they need. */
function entryRoutes(path: string, kind: string, ...may: ReturnType<typeof requirePermission>[]) {
  userTemplateRoutes.get(path, ...may, async (req: Request, res: Response, next) => {
    try {
      const { prisma } = req.app.locals;
      const entries = await prisma.userTemplate.findMany({ where: { kind }, orderBy: { name: 'asc' }, select: LIST_FIELDS });
      res.json(await withAvatars(prisma, entries, (e: { createdById: number | null }) => ({ id: e.createdById })));
    } catch (err) { next(err); }
  });

  userTemplateRoutes.get(`${path}/:id`, ...may, async (req: Request, res: Response, next) => {
    try {
      res.json(await entry(req, req.params.id, kind));
    } catch (err) { next(err); }
  });

  userTemplateRoutes.delete(`${path}/:id`, ...may, async (req: Request, res: Response, next) => {
    try {
      const row = await ownEntry(req, req.params.id, kind);
      await req.app.locals.prisma.userTemplate.delete({ where: { id: row.id } });
      res.status(204).end();
    } catch (err) { next(err); }
  });
}

entryRoutes('/flows', 'flow', requirePermission('bots.manage'));

// Save a flow: { botId, name, description?, author?, names? (input key -> object names, hints for the target), replaceId? }.
userTemplateRoutes.post('/flows', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const { botId, name, description, author, names = {}, replaceId } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim()) throw new AppError(400, 'A name is required');
    if ((description !== undefined && typeof description !== 'string') || (author !== undefined && typeof author !== 'string')) throw new AppError(400, 'description and author must be texts');
    if (typeof names !== 'object' || names === null || Array.isArray(names)) throw new AppError(400, 'names must map input keys to lists of names');
    const bot = Number.isInteger(botId) ? await prisma.botFlow.findUnique({ where: { id: botId } }) : null;
    if (!bot) throw new AppError(404, 'Bot flow not found');
    await assertServerAccess(req, prisma, bot.serverConfigId, bot.virtualServerId);
    const replace = replaceId === undefined ? undefined : await ownEntry(req, replaceId);

    const { template } = await flowAsTemplate(prisma, bot);
    template.name = name.trim();
    if (description?.trim()) template.description = description.trim(); else delete template.description;
    if (author?.trim()) template.author = author.trim(); else delete template.author;
    // checkFlowTemplate validates the lists; they only help the target pick its objects by name.
    for (const input of template.inputs) if (names[input.key] !== undefined) input.names = names[input.key];
    res.status(replace ? 200 : 201).json(await store(req, template, replace));
  } catch (err) { next(err); }
});

// Take a template file into the library: admin only, like an import.
userTemplateRoutes.post('/flows/file', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { file } = req.body ?? {};
    if (typeof file !== 'string') throw new AppError(400, 'file must be the template file content');
    const check = parseFlowTemplate(file);
    if (!check.ok) return void res.status(400).json({ error: 'The template file is not valid', details: check.errors });
    res.status(201).json(await store(req, check.template));
  } catch (err) { next(err); }
});

/**
 * Server groups, channel groups and channels (#714), with their permissions: whoever may edit both on a server saves
 * them, built here from TeamSpeak's own snapshot. Members, channel passwords and own icons are not in the file.
 */
for (const kind of Object.keys(LIBRARY_PATHS) as SnapshotObjectKind[]) {
  const path = `/${LIBRARY_PATHS[kind]}`;
  const may = [requirePermission(kind === 'channel' ? 'channels.edit' : 'groups.edit'), requirePermission('permissions.edit')];
  entryRoutes(path, kind, ...may);

  userTemplateRoutes.post(path, ...may, async (req: Request, res: Response, next) => {
    try {
      const { prisma, connectionPool } = req.app.locals as { prisma: PrismaClient; connectionPool: ConnectionPool };
      const { serverConfigId, virtualServerId, ids: raw, description, replace } = (req.body ?? {}) as Partial<LibrarySaveRequest>;
      if (!Number.isInteger(serverConfigId) || !Number.isInteger(virtualServerId) || virtualServerId! < 1) throw new AppError(400, 'serverConfigId and virtualServerId are required');
      if (description !== undefined && typeof description !== 'string') throw new AppError(400, 'description must be a text');
      if (replace !== undefined && typeof replace !== 'boolean') throw new AppError(400, 'replace must be true or false');
      const ids = bulkIds(raw, 'ids');
      await assertServerAccess(req, prisma, serverConfigId!, virtualServerId!);
      const live = await connectionPool.getClient(serverConfigId!).execute(virtualServerId!, 'serversnapshotcreate');
      const snap = readSnapshot((Array.isArray(live) ? live[0] : live) ?? {});

      const outcomes: BulkOutcome[] = [];
      const written: number[] = []; // two channels of the same name must not replace each other
      for (const id of ids) {
        const file = await objectTemplate(snap, kind, id);
        if (!file) { outcomes.push({ id, name: `#${id}`, status: 'skipped', reason: 'not-in-snapshot' }); continue; }
        const own = req.user!.role === 'admin' ? {} : { createdById: req.user!.id };
        const old = replace ? await prisma.userTemplate.findFirst({ where: { kind, name: file.name, id: { notIn: written }, ...own }, orderBy: { updatedAt: 'desc' } }) : null;
        const data = { name: file.name, description: description?.trim().slice(0, 2000) || null, version: old ? nextMinor(old.version) : '1.0.0', file: JSON.stringify(file) };
        const saved = old
          ? await prisma.userTemplate.update({ where: { id: old.id }, data })
          : await prisma.userTemplate.create({ data: { ...data, kind, createdById: req.user!.id, createdByName: req.user!.username } });
        written.push(saved.id);
        outcomes.push({ id, name: file.name, status: 'ok' });
      }
      sendBulk(res, outcomes);
    } catch (err) { next(err); }
  });
}
