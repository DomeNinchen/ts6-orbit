import { Router, Request, Response } from 'express';
import { nanoid } from 'nanoid';
import { requirePermission } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { widgetDataCache } from './widget-public.routes.js';
import { parseChannelList, parseFaq } from '../widget/build-widget-tree.js';
import { grantCovers, grantOf } from '../utils/vs-access.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import {
  WIDGET_ABOUT_MAX_LENGTH, WIDGET_FAQ_ANSWER_MAX_LENGTH, WIDGET_FAQ_MAX_ENTRIES, WIDGET_FAQ_QUESTION_MAX_LENGTH, WIDGET_PUBLIC_PATH_PATTERN,
  WIDGET_RULES_MAX_LENGTH, WIDGET_THEMES, type WidgetChannelOption,
} from '@ts6/common';

// The embed widgets and their public server pages (#555). widgets.manage, admin-only by default;
// a non-admin only ever sees and changes the widgets of the virtual servers their grant covers.
export const widgetRoutes: Router = Router();

const include = { serverConfig: { select: { id: true, name: true, host: true } } };
const MAX_PICKED_CHANNELS = 5000;

async function assertAccess(req: Request, serverConfigId: number, virtualServerId: number): Promise<void> {
  if (req.user!.role === 'admin') return;
  const grant = await grantOf(req.app.locals.prisma, req.user!.id, serverConfigId);
  if (!grantCovers(grant, virtualServerId)) throw new AppError(403, 'No access to this virtual server');
}

/** The stored row as the API returns it: the channel selections and the FAQ as lists. */
function toConfig(w: any) {
  return { ...w, visibleChannels: parseChannelList(w.visibleChannels), bannerChannels: parseChannelList(w.bannerChannels), faq: parseFaq(w.faq) };
}

/** The settings of a create or update body, validated; absent fields stay absent. */
function settingsOf(body: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 100) throw new AppError(400, 'Invalid name');
    out.name = body.name.trim();
  }
  if (body.theme !== undefined) {
    if (!Object.prototype.hasOwnProperty.call(WIDGET_THEMES, body.theme)) throw new AppError(400, 'Invalid theme');
    out.theme = body.theme;
  }
  for (const key of ['enabled', 'showChannelTree', 'showClients', 'hideEmptyChannels', 'showBanners'] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') throw new AppError(400, `Invalid ${key}`);
    out[key] = body[key];
  }
  if (body.maxChannelDepth !== undefined) {
    if (!Number.isInteger(body.maxChannelDepth) || body.maxChannelDepth < 1 || body.maxChannelDepth > 10) throw new AppError(400, 'Invalid maxChannelDepth');
    out.maxChannelDepth = body.maxChannelDepth;
  }
  if (body.displayMode !== undefined) {
    if (body.displayMode !== 'simple' && body.displayMode !== 'page') throw new AppError(400, 'Invalid displayMode');
    out.displayMode = body.displayMode;
  }
  if (body.publicPath !== undefined) {
    const path = typeof body.publicPath === 'string' ? body.publicPath.trim().toLowerCase() : body.publicPath;
    if (path === null || path === '') out.publicPath = null;
    else if (typeof path === 'string' && WIDGET_PUBLIC_PATH_PATTERN.test(path)) out.publicPath = path;
    else throw new AppError(400, 'The path may only use a-z, 0-9 and "-" (3-40 characters, not starting or ending with "-")', undefined, 'INVALID_PUBLIC_PATH');
  }
  if (body.channelVisibility !== undefined) {
    if (body.channelVisibility !== 'all' && body.channelVisibility !== 'selected') throw new AppError(400, 'Invalid channelVisibility');
    out.channelVisibility = body.channelVisibility;
  }
  for (const key of ['visibleChannels', 'bannerChannels'] as const) {
    const list = body[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > MAX_PICKED_CHANNELS || !list.every((cid) => Number.isSafeInteger(cid) && cid > 0)) {
      throw new AppError(400, `Invalid ${key}`);
    }
    out[key] = JSON.stringify([...new Set(list)]);
  }
  if (body.publicAddress !== undefined) {
    // Goes into a ts3server:// link as the host: a host name, IPv4 or [IPv6] address, nothing that could add parameters.
    const address = typeof body.publicAddress === 'string' ? body.publicAddress.trim() : null;
    if (address === null || address.length > 253 || (address !== '' && !/^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)$/.test(address))) {
      throw new AppError(400, 'Invalid public address', undefined, 'INVALID_PUBLIC_ADDRESS');
    }
    out.publicAddress = address;
  }
  for (const key of ['aboutEnabled', 'rulesEnabled', 'faqEnabled'] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') throw new AppError(400, `Invalid ${key}`);
    out[key] = body[key];
  }
  if (body.about !== undefined) {
    if (typeof body.about !== 'string' || body.about.length > WIDGET_ABOUT_MAX_LENGTH) throw new AppError(400, 'Invalid about text', undefined, 'INVALID_ABOUT');
    out.about = body.about;
  }
  if (body.rules !== undefined) {
    if (typeof body.rules !== 'string' || body.rules.length > WIDGET_RULES_MAX_LENGTH) throw new AppError(400, 'Invalid rules', undefined, 'INVALID_RULES');
    out.rules = body.rules;
  }
  if (body.faq !== undefined) {
    // The whole list is sent on every change, in page order, so a reorder is just a new array.
    const list = body.faq;
    const valid = Array.isArray(list) && list.length <= WIDGET_FAQ_MAX_ENTRIES && list.every((e) =>
      e && typeof e === 'object'
      && typeof e.question === 'string' && e.question.trim() !== '' && e.question.length <= WIDGET_FAQ_QUESTION_MAX_LENGTH
      && typeof e.answer === 'string' && e.answer.trim() !== '' && e.answer.length <= WIDGET_FAQ_ANSWER_MAX_LENGTH);
    if (!valid) throw new AppError(400, 'Invalid FAQ', undefined, 'INVALID_FAQ');
    out.faq = JSON.stringify(list.map((e: any) => ({ question: e.question.trim(), answer: e.answer.trim() })));
  }
  return out;
}

/** Prisma's unique-constraint error on the readable path. */
const pathTaken = (err: any) => err?.code === 'P2002' ? new AppError(409, 'This path is already used by another widget', undefined, 'PUBLIC_PATH_TAKEN') : err;

async function findWidget(req: Request) {
  const id = Number.parseInt(String(req.params.id));
  const existing = Number.isInteger(id) ? await req.app.locals.prisma.widget.findUnique({ where: { id } }) : null;
  if (!existing) throw new AppError(404, 'Widget not found');
  await assertAccess(req, existing.serverConfigId, existing.virtualServerId);
  return existing;
}

// GET / — the widgets of the virtual servers the user may access (each carries its public token)
widgetRoutes.get('/', requirePermission('widgets.manage'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const isAdmin = req.user!.role === 'admin';
    const all = await prisma.widget.findMany({ orderBy: { createdAt: 'desc' }, include });
    const grants = new Map<number, Awaited<ReturnType<typeof grantOf>>>();
    if (!isAdmin) for (const id of new Set<number>(all.map((w: any) => w.serverConfigId))) grants.set(id, await grantOf(prisma, req.user!.id, id));
    const widgets = isAdmin ? all : all.filter((w: any) => grantCovers(grants.get(w.serverConfigId) ?? null, w.virtualServerId));
    res.json(widgets.map(toConfig));
  } catch (err) { next(err); }
});

// GET /channels?serverConfigId=&virtualServerId= — the channel list for the visibility picker
widgetRoutes.get('/channels', requirePermission('widgets.manage'), async (req: Request, res: Response, next) => {
  try {
    const serverConfigId = Number(req.query.serverConfigId);
    const virtualServerId = Number(req.query.virtualServerId);
    if (!Number.isInteger(serverConfigId) || !Number.isInteger(virtualServerId)) throw new AppError(400, 'serverConfigId and virtualServerId are required');
    await assertAccess(req, serverConfigId, virtualServerId);
    const pool: ConnectionPool = req.app.locals.connectionPool;
    const rows = await pool.getClient(serverConfigId).execute(virtualServerId, 'channellist', { '-flags': '' });
    const channels: WidgetChannelOption[] = (Array.isArray(rows) ? rows : []).map((ch: any) => ({
      cid: Number(ch.cid),
      pid: Number(ch.pid),
      name: String(ch.channel_name ?? ''),
      hasPassword: Number(ch.channel_flag_password) === 1,
    }));
    res.json(channels);
  } catch (err) { next(err); }
});

// POST / — create a widget
widgetRoutes.post('/', requirePermission('widgets.manage'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const { serverConfigId, virtualServerId } = req.body;
    if (!req.body.name || !Number.isInteger(serverConfigId)) throw new AppError(400, 'name and serverConfigId are required');
    const sid = virtualServerId ?? 1;
    if (!Number.isInteger(sid) || sid < 1) throw new AppError(400, 'Invalid virtualServerId');
    await assertAccess(req, serverConfigId, sid);

    const serverConfig = await prisma.tsServerConfig.findUnique({ where: { id: serverConfigId } });
    if (!serverConfig) throw new AppError(404, 'Server config not found');

    const widget = await prisma.widget.create({
      data: { ...settingsOf(req.body), token: nanoid(21), serverConfigId, virtualServerId: sid },
      include,
    }).catch((err: any) => { throw pathTaken(err); });

    res.status(201).json(toConfig(widget));
  } catch (err) { next(err); }
});

// PATCH /:id — change a widget's settings (its server stays)
widgetRoutes.patch('/:id', requirePermission('widgets.manage'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const existing = await findWidget(req);
    const data = settingsOf(req.body);
    const widget = await prisma.widget.update({ where: { id: existing.id }, data, include })
      .catch((err: any) => { throw pathTaken(err); });
    widgetDataCache.delete(existing.token);
    res.json(toConfig(widget));
  } catch (err) { next(err); }
});

// DELETE /:id
widgetRoutes.delete('/:id', requirePermission('widgets.manage'), async (req: Request, res: Response, next) => {
  try {
    const existing = await findWidget(req);
    widgetDataCache.delete(existing.token);
    await req.app.locals.prisma.widget.delete({ where: { id: existing.id } });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /:id/regenerate-token — rotate the token (the readable path stays)
widgetRoutes.post('/:id/regenerate-token', requirePermission('widgets.manage'), async (req: Request, res: Response, next) => {
  try {
    const existing = await findWidget(req);
    widgetDataCache.delete(existing.token);
    const widget = await req.app.locals.prisma.widget.update({ where: { id: existing.id }, data: { token: nanoid(21) }, include });
    res.json(toConfig(widget));
  } catch (err) { next(err); }
});
