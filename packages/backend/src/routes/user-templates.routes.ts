import { Router, Request, Response } from 'express';
import { requirePermission, requireRole } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { assertServerAccess, flowAsTemplate } from './bots.routes.js';
import { withAvatars } from '../utils/user-avatar.js';
import { checkFlowTemplate, parseFlowTemplate, stripFlowSecrets, templateNodes, type FlowTemplateFile } from '@ts6/common';

/**
 * The template library (#556): flows saved once for the whole instance, independent of the original and its server.
 * Saving needs bots.manage (like an export) and is built here from the flow, never sent by the client, so the secrets
 * are always emptied. Deploying is the existing POST /api/bots/import with the stored file (admin only).
 * Taking a file into the library is admin only too (like an import). Only the creator or an admin replaces or deletes.
 */
export const userTemplateRoutes: Router = Router();

const LIST_FIELDS = { id: true, name: true, description: true, version: true, createdById: true, createdByName: true, createdAt: true, updatedAt: true } as const;

/** A flow entry of the library, or 404. */
async function entry(req: Request, raw: unknown) {
  const id = Number(raw);
  const row = Number.isInteger(id) ? await req.app.locals.prisma.userTemplate.findUnique({ where: { id } }) : null;
  if (!row || row.kind !== 'flow') throw new AppError(404, 'Template not found');
  return row;
}

async function ownEntry(req: Request, raw: unknown) {
  const row = await entry(req, raw);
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

userTemplateRoutes.get('/flows', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const { prisma } = req.app.locals;
    const entries = await prisma.userTemplate.findMany({ where: { kind: 'flow' }, orderBy: { name: 'asc' }, select: LIST_FIELDS });
    res.json(await withAvatars(prisma, entries, (e: { createdById: number | null }) => ({ id: e.createdById })));
  } catch (err) { next(err); }
});

userTemplateRoutes.get('/flows/:id', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    res.json(await entry(req, req.params.id));
  } catch (err) { next(err); }
});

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

userTemplateRoutes.delete('/flows/:id', requirePermission('bots.manage'), async (req: Request, res: Response, next) => {
  try {
    const row = await ownEntry(req, req.params.id);
    await req.app.locals.prisma.userTemplate.delete({ where: { id: row.id } });
    res.status(204).end();
  } catch (err) { next(err); }
});
