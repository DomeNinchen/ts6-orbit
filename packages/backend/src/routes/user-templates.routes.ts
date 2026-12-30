import { Router, Request, Response } from 'express';
import { requirePermission, requireRole } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { assertServerAccess, flowAsTemplate } from './bots.routes.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { withAvatars } from '../utils/user-avatar.js';
import { objectTemplate, readServerTemplate, templateHash } from '../utils/server-template.js';
import { addEntries, arrangePackage, emptyPackage, linkFlows, nextMinor } from '../utils/template-package.js';
import { musicBotFromForm, readForeignMusicBots } from './music-bots.routes.js';
import { readSnapshot } from '../utils/ts-snapshot.js';
import { bulkIds, sendBulk } from '../utils/bulk.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { checkFlowTemplate, LIBRARY_PATHS, parseFlowTemplate, stripFlowSecrets, templateNodes, type BulkOutcome, type FlowTemplateFile, type LibrarySaveRequest, type ServerTemplateFile, type PackageComposition, type PackageLayout, type PackageSaveRequest, type PackageSource, type PackageSaveResult, type SnapshotObjectKind } from '@ts6/common';

/**
 * The template library: flows (#556), server groups, channel groups and channels (#714; at the end) saved once for the
 * whole instance, independent of the original and its server, and packages of them. The music bots' part is in music-bots.routes.ts.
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

/** Empties the secrets in a flow and lists them with what is to fill in after an import. */
function withoutSecrets(template: FlowTemplateFile): void {
  for (const t of stripFlowSecrets(templateNodes(template))) {
    if (!template.secrets.some((s) => s.node === t.node && s.field === t.field)) template.secrets.push(t);
  }
}

/** Stores a checked file, as a new entry or in place of `replace`. Secrets are emptied once more on the way in. */
async function store(req: Request, template: FlowTemplateFile, replace?: { id: number; file: string }) {
  withoutSecrets(template);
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
function entryRoutes(path: string, kind: string, ...may: Array<ReturnType<typeof requirePermission>>) {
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

/**
 * Packages (#714): server templates kept here, put together from entries of the library, admin only. A package holds a copy
 * of what was put in, so neither the library nor another package changes with it.
 */
entryRoutes('/packages', 'package', requireRole('admin'));

const isRefs = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((n) => Number.isInteger(n)));
export function readLayout(raw: unknown): PackageLayout {
  const l = raw as PackageLayout;
  if (l === null || typeof l !== 'object' || ![l.serverGroups, l.channelGroups, l.flows, l.musicBots].every(isRefs) || (l.server !== undefined && typeof l.server !== 'boolean')
    || !(l.channels === undefined || (Array.isArray(l.channels) && l.channels.every((c) => Number.isInteger(c?.ref) && Number.isInteger(c?.parent))))) {
    throw new AppError(400, 'layout: groups, flows and music bots are lists of numbers, channels name ref and parent, server is true or false');
  }
  if (l.changes !== undefined && (l.changes === null || typeof l.changes !== 'object')) throw new AppError(400, 'layout: changes must be an object');
  return l;
}

const PACKAGE_CHANGED = () => new AppError(409, 'The package was changed in the meantime', undefined, 'PACKAGE_CHANGED');

/** What only shows in the whole: too much of something, two channels of one name side by side. */
function checkPackage(file: ServerTemplateFile): ServerTemplateFile {
  try { return readServerTemplate(file); } catch (err) { throw new AppError(400, 'The package cannot be used like this', (err as AppError).details, 'PACKAGE_INVALID'); }
}

/** Puts entries of the library and new music bots into the file (in place). */
async function putIn(prisma: PrismaClient, file: ServerTemplateFile, { entryIds, newMusicBots = [] }: PackageSource): Promise<PackageSaveResult['entries']> {
  const ids = entryIds === undefined ? [] : bulkIds(entryIds, 'entryIds');
  const rows = ids.length ? await prisma.userTemplate.findMany({ where: { id: { in: ids }, kind: { not: 'package' } } }) : [];
  if (rows.length !== ids.length) throw new AppError(404, 'Template not found');
  if (!Array.isArray(newMusicBots) || newMusicBots.length > 100) throw new AppError(400, 'newMusicBots must be a list of at most 100');
  const entries = addEntries(file, ids.map((id) => rows.find((r) => r.id === id)!));
  for (const form of newMusicBots) {
    const bot = await musicBotFromForm(prisma, form);
    if (file.musicBots?.some((b) => b.name === bot.name)) throw new AppError(400, 'There is a music bot of this name in it already', bot.name, 'MUSIC_BOT_TWICE');
    (file.musicBots ??= []).push(bot);
  }
  return entries;
}

/** What is to be deployed, as it is now: a package, or a free choice of the library. */
export async function composePackage(prisma: PrismaClient, source: PackageSource): Promise<PackageComposition> {
  let file = emptyPackage('Deploy');
  if (source.packageId !== undefined) {
    const row = Number.isInteger(source.packageId) ? await prisma.userTemplate.findUnique({ where: { id: source.packageId } }) : null;
    if (row?.kind !== 'package') throw new AppError(404, 'Template not found');
    file = readServerTemplate(JSON.parse(row.file));
  }
  await putIn(prisma, file, source);
  return { file: checkPackage(file), hash: templateHash(file) };
}

/** The composition with the changes that were made to it in the preview. */
export async function composeArranged(prisma: PrismaClient, source: PackageSource & { hash?: string; layout?: PackageLayout }): Promise<ServerTemplateFile> {
  const { file, hash } = await composePackage(prisma, source);
  if (source.hash !== undefined && source.hash !== hash) throw PACKAGE_CHANGED();
  if (source.layout === undefined) return file;
  if (source.hash === undefined) throw new AppError(400, 'A layout needs the hash of the composition it was made for');
  const arranged = arrangePackage(file, readLayout(source.layout));
  linkFlows(arranged);
  return checkPackage(arranged);
}

/** Downloaded it has to fit into a request again, which may have 10 MB. */
const PACKAGE_MAX_BYTES = 9 * 1024 * 1024;

/** Creates a package, or a new version of `old`: arranged as asked for, then with the entries put in. */
async function savePackage(req: Request, old?: { id: number; name: string; description: string | null; version: string; file: string }): Promise<PackageSaveResult> {
  const prisma: PrismaClient = req.app.locals.prisma;
  const { name = old?.name, description = old?.description ?? undefined, file: raw, layout, version, hash, ...source } = (req.body ?? {}) as PackageSaveRequest;
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) throw new AppError(400, 'A name of 1 to 100 characters is required');
  if (description !== undefined && typeof description !== 'string') throw new AppError(400, 'description must be a text');

  let file = old ? readServerTemplate(JSON.parse(old.file)) : emptyPackage(name.trim());
  if (!old && raw !== undefined) {
    file = readServerTemplate(raw);
    file.flows?.forEach(withoutSecrets);
    readForeignMusicBots(file.musicBots);
  }
  if (old && layout !== undefined) {
    if (version !== old.version) throw PACKAGE_CHANGED();
    file = arrangePackage(file, readLayout(layout));
    linkFlows(file);
  }
  let entries: PackageSaveResult['entries'] = [];
  if (!old && layout !== undefined) file = await composeArranged(prisma, { entryIds: source.entryIds, newMusicBots: source.newMusicBots, layout, hash });
  else entries = await putIn(prisma, file, source);
  file.name = name.trim();
  checkPackage(file);
  if (Buffer.byteLength(JSON.stringify(file)) > PACKAGE_MAX_BYTES) throw new AppError(400, 'The package would be larger than 9 MB, most of it the pictures of its music bots', undefined, 'PACKAGE_TOO_LARGE');

  const data = { name: file.name, description: description?.trim().slice(0, 2000) || null, version: old ? nextMinor(old.version) : '1.0.0', file: JSON.stringify(file) };
  if (!old) return { ...await prisma.userTemplate.create({ data: { ...data, kind: 'package', createdById: req.user!.id, createdByName: req.user!.username }, select: { id: true, name: true, version: true } }), entries };
  // Only on top of the version it was made from: somebody may have saved meanwhile.
  const { count } = await prisma.userTemplate.updateMany({ where: { id: old.id, version: old.version }, data });
  if (count === 0) throw PACKAGE_CHANGED();
  return { id: old.id, name: data.name, version: data.version, entries };
}

userTemplateRoutes.post('/packages', requireRole('admin'), async (req: Request, res: Response, next) => {
  try { res.status(201).json(await savePackage(req)); } catch (err) { next(err); }
});

// What the preview of a deploy shows and changes; saves nothing.
userTemplateRoutes.post('/packages/compose', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    res.locals.dryRun = true;
    res.json(await composePackage(req.app.locals.prisma, (req.body ?? {}) as PackageSource));
  } catch (err) { next(err); }
});

userTemplateRoutes.put('/packages/:id', requireRole('admin'), async (req: Request, res: Response, next) => {
  try { res.json(await savePackage(req, await entry(req, req.params.id, 'package'))); } catch (err) { next(err); }
});
