/**
 * Telegram bot (issue #506). The admin's settings and the list of linked accounts, and every user's
 * own link: a one-time code (needs telegram.use), the link's state and unlinking (any signed-in user,
 * so someone whose role lost telegram.use can still remove their link). The user id always comes
 * from the token, never from the request, on the /me routes.
 */

import { Router, type Request, type Response } from 'express';
import type { TelegramLinkCode, TelegramLinkInfo, TelegramMe, TelegramSettingsInput } from '@ts6/common';
import { AppError } from '../middleware/error-handler.js';
import { requireRole, requirePermission } from '../middleware/rbac.js';
import { mayRole } from '../utils/role-table.js';
import { getTelegramSettings, isPlausibleToken, normalizeApiBaseUrl, setTelegramSettings } from '../telegram/settings.js';
import type { TelegramBot } from '../telegram/bot.js';
import type { TelegramLinkCodes } from '../telegram/link-codes.js';
import { withAvatars } from '../utils/user-avatar.js';

const telegramRoutes: Router = Router();

const botOf = (req: Request) => req.app.locals.telegramBot as TelegramBot;
const codesOf = (req: Request) => req.app.locals.telegramCodes as TelegramLinkCodes;

async function settingsView(req: Request) {
  return { settings: await getTelegramSettings(req.app.locals.prisma), status: botOf(req).status() };
}

// GET /api/telegram/settings - the settings (never the token) and how the bot is doing
telegramRoutes.get('/settings', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    res.json(await settingsView(req));
  } catch (err) { next(err); }
});

// PUT /api/telegram/settings - { enabled, apiBaseUrl, token? } and restart the bot with them
telegramRoutes.put('/settings', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const body = (req.body ?? {}) as Partial<TelegramSettingsInput>;
    if (typeof body.enabled !== 'boolean') throw new AppError(400, 'enabled must be true or false');
    const apiBaseUrl = normalizeApiBaseUrl(body.apiBaseUrl ?? '');
    if (!apiBaseUrl) throw new AppError(400, 'The API address must be an http(s) address without user, query or fragment');
    if (body.token !== undefined && body.token !== null && !isPlausibleToken(body.token)) {
      throw new AppError(400, 'This does not look like a bot token from BotFather (123456789:ABC...)');
    }
    const prisma = req.app.locals.prisma;
    const current = await getTelegramSettings(prisma);
    const willHaveToken = body.token === undefined ? current.tokenSet : body.token !== null;
    if (body.enabled && !willHaveToken) throw new AppError(400, 'Enter a bot token before switching the bot on');

    await setTelegramSettings(prisma, { enabled: body.enabled, apiBaseUrl, token: body.token });
    await botOf(req).start();
    res.json(await settingsView(req));
  } catch (err) { next(err); }
});

// GET /api/telegram/links - every linked Telegram account
telegramRoutes.get('/links', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const rows = await req.app.locals.prisma.telegramLink.findMany({ include: { user: { select: { username: true } } }, orderBy: { createdAt: 'asc' } });
    const links: TelegramLinkInfo[] = rows.map((r: any) => ({
      userId: r.userId, username: r.user.username, telegramUsername: r.telegramUsername, telegramName: r.telegramName, createdAt: r.createdAt.toISOString(),
    }));
    res.json(await withAvatars(req.app.locals.prisma, links, (l) => ({ id: l.userId })));
  } catch (err) { next(err); }
});

// DELETE /api/telegram/links/:userId - remove a user's link
telegramRoutes.delete('/links/:userId', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const userId = Number(req.params.userId);
    if (!Number.isInteger(userId) || userId <= 0) throw new AppError(400, 'Invalid user id');
    const { count } = await req.app.locals.prisma.telegramLink.deleteMany({ where: { userId } });
    if (count === 0) throw new AppError(404, 'This user has no linked Telegram account');
    res.json({ success: true });
  } catch (err) { next(err); }
});

// GET /api/telegram/me - the caller's own link and whether they can make one
telegramRoutes.get('/me', async (req: Request, res: Response, next) => {
  try {
    const row = await req.app.locals.prisma.telegramLink.findUnique({ where: { userId: req.user!.id } });
    const status = botOf(req).status();
    const me: TelegramMe = {
      available: status.state === 'running',
      mayUse: mayRole(req.user!.role, 'telegram.use'),
      botUsername: status.botUsername,
      link: row ? { telegramUsername: row.telegramUsername, telegramName: row.telegramName, createdAt: row.createdAt.toISOString() } : null,
    };
    res.json(me);
  } catch (err) { next(err); }
});

// POST /api/telegram/me/code - a one-time code (10 min) to send to the bot
telegramRoutes.post('/me/code', requirePermission('telegram.use'), async (req: Request, res: Response, next) => {
  try {
    const status = botOf(req).status();
    if (status.state !== 'running') throw new AppError(409, 'The Telegram bot is not running');
    const issued = codesOf(req).issue(req.user!.id);
    if (!issued) throw new AppError(429, 'Too many codes, please try again in 15 minutes');
    const out: TelegramLinkCode = {
      code: issued.code,
      expiresAt: new Date(issued.expiresAt).toISOString(),
      deepLink: status.botUsername ? `https://t.me/${status.botUsername}?start=${issued.code}` : null,
    };
    res.json(out);
  } catch (err) { next(err); }
});

// DELETE /api/telegram/me - remove the caller's own link (and any open code)
telegramRoutes.delete('/me', async (req: Request, res: Response, next) => {
  try {
    codesOf(req).revoke(req.user!.id);
    await req.app.locals.prisma.telegramLink.deleteMany({ where: { userId: req.user!.id } });
    res.json({ success: true });
  } catch (err) { next(err); }
});

export { telegramRoutes };
