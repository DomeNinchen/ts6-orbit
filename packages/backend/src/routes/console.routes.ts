import { Router, Request, Response } from 'express';
import {
  CONSOLE_EVENT_CATEGORIES,
  isConsoleEventCategory,
  type ConsoleAuditStatus,
  type ConsoleErrorBody,
  type ConsoleEventCategory,
} from '@ts6/common';
import { requireRole } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { listAudit } from '../console/audit.js';
import { withAvatars } from '../utils/user-avatar.js';
import { executeConsoleCommand } from '../console/execute.js';
import type { EventSessionManager } from '../console/event-sessions.js';
import { openEventStream } from '../console/event-stream.js';
import { getConsoleSettings } from '../utils/console-settings.js';

/**
 * The admin query console: run any ServerQuery command over the server's normal
 * WebQuery connection, and read back the audit trail of what was run.
 *
 * Admin only, and unlike the bot-flow "webquery" action it deliberately does not
 * use bot-engine/command-whitelist.ts - that list keeps automation away from
 * destructive commands, while here an admin is expected to be able to run them.
 * The safety net is different: dangerous commands need a typed confirmation
 * (console/execute.ts), secrets are kept out of the audit trail, and every
 * command sent is recorded with the user who sent it.
 */
export const consoleRoutes: Router = Router({ mergeParams: true });

consoleRoutes.use(requireRole('admin'));

function sendError(res: Response, httpStatus: number, body: ConsoleErrorBody): void {
  if (body.retryAfterMs !== undefined) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(body.retryAfterMs / 1000))));
  }
  res.status(httpStatus).json(body);
}

consoleRoutes.post('/execute', async (req: Request, res: Response, next) => {
  try {
    const configId = Number.parseInt(String(req.params.configId));
    const { sid, line, confirm } = (req.body ?? {}) as { sid?: unknown; line?: unknown; confirm?: unknown };

    if (!Number.isInteger(sid) || (sid as number) < 0) {
      return sendError(res, 400, { code: 'INVALID_REQUEST', error: 'sid must be a whole number, 0 or higher' });
    }
    if (typeof line !== 'string') {
      return sendError(res, 400, { code: 'INVALID_REQUEST', error: 'line must be a string' });
    }
    if (confirm !== undefined && typeof confirm !== 'string') {
      return sendError(res, 400, { code: 'INVALID_REQUEST', error: 'confirm must be a string' });
    }

    const prisma = req.app.locals.prisma;
    const pool: ConnectionPool = req.app.locals.connectionPool;
    if (!pool.hasClient(configId)) {
      return sendError(res, 404, { code: 'NO_CONNECTION', error: 'This server has no active WebQuery connection' });
    }
    const server = await prisma.tsServerConfig.findUnique({ where: { id: configId }, select: { name: true } });
    if (!server) throw new AppError(404, 'Server not found');

    const outcome = await executeConsoleCommand({
      prisma,
      pool,
      user: { id: req.user!.id, username: req.user!.username },
      configId,
      serverName: server.name,
      sid: sid as number,
      line,
      confirm,
      settings: await getConsoleSettings(prisma),
    });

    if (!outcome.ok) return sendError(res, outcome.httpStatus, outcome.body);
    res.json(outcome.response);
  } catch (err) { next(err); }
});

type EventRequest =
  | { ok: true; sid: number; categories: ConsoleEventCategory[]; textChannelId: number | null }
  | { ok: false; error: string };

function parseEventRequest(query: Request['query']): EventRequest {
  const sid = Number(query.sid);
  if (typeof query.sid !== 'string' || !Number.isInteger(sid) || sid < 1) {
    return { ok: false, error: 'sid must be the number of a virtual server, 1 or higher' };
  }

  const asked = String(query.categories ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (asked.length === 0 || !asked.every(isConsoleEventCategory)) {
    return { ok: false, error: `categories must be a list of: ${CONSOLE_EVENT_CATEGORIES.join(', ')}` };
  }
  // In the order the console lists them, each once.
  const categories = CONSOLE_EVENT_CATEGORIES.filter((category) => asked.includes(category));

  let textChannelId: number | null = null;
  if (categories.includes('textchannel')) {
    textChannelId = Number(query.channel);
    if (typeof query.channel !== 'string' || !Number.isInteger(textChannelId) || textChannelId < 1) {
      return { ok: false, error: 'channel must be the id of the channel whose chat is to be heard' };
    }
  }
  return { ok: true, sid, categories, textChannelId };
}

// Live events of one virtual server as a server-sent-events stream; see console/event-stream.ts.
// A GET, but not a cacheable one: it opens a listener and holds it until the browser lets go.
consoleRoutes.get('/events', async (req: Request, res: Response, next) => {
  try {
    const configId = Number.parseInt(String(req.params.configId));
    const request = parseEventRequest(req.query);
    if (!request.ok) return sendError(res, 400, { code: 'INVALID_REQUEST', error: request.error });

    const prisma = req.app.locals.prisma;
    const manager: EventSessionManager | undefined = req.app.locals.consoleEvents;
    if (!manager) throw new AppError(503, 'The event listener is not available');

    const server = await prisma.tsServerConfig.findUnique({
      where: { id: configId },
      select: { name: true, sshUsername: true, sshPassword: true, sshPort: true },
    });
    if (!server) throw new AppError(404, 'Server not found');
    // WebQuery can not register for events (TeamSpeak answers 5120), so this is SSH or nothing.
    if (!server.sshUsername || !server.sshPassword || !server.sshPort) {
      return sendError(res, 409, {
        code: 'SSH_NOT_CONFIGURED',
        error: 'Live events need SSH credentials for this server connection, because WebQuery can not register for events',
      });
    }

    const outcome = await openEventStream({
      req,
      res,
      prisma,
      manager,
      user: { id: req.user!.id, username: req.user!.username },
      configId,
      serverName: server.name,
      sid: request.sid,
      categories: request.categories,
      textChannelId: request.textChannelId,
      settings: await getConsoleSettings(prisma),
    });
    if (!outcome.ok) sendError(res, outcome.httpStatus, outcome.body);
  } catch (err) { next(err); }
});

const AUDIT_STATUSES: readonly ConsoleAuditStatus[] = ['pending', 'ok', 'error'];

// The audit trail, newest first. Not scoped to the server in the URL unless asked to be:
// it is an admin's overview of everything the console did, on every server.
consoleRoutes.get('/log', async (req: Request, res: Response, next) => {
  try {
    const limit = Math.min(200, Math.max(1, Number.parseInt(String(req.query.limit ?? '50')) || 50));
    const beforeRaw = req.query.before !== undefined ? Number.parseInt(String(req.query.before)) : undefined;
    const status = String(req.query.status ?? '');
    const search = String(req.query.search ?? '').trim();

    const { prisma } = req.app.locals;
    const log = await listAudit(prisma, {
      limit,
      before: beforeRaw !== undefined && Number.isInteger(beforeRaw) ? beforeRaw : undefined,
      serverConfigId: req.query.thisServer === '1' ? Number.parseInt(String(req.params.configId)) : undefined,
      status: (AUDIT_STATUSES as readonly string[]).includes(status) ? (status as ConsoleAuditStatus) : undefined,
      dangerOnly: req.query.dangerOnly === '1',
      search: search || undefined,
    });
    res.json({ ...log, items: await withAvatars(prisma, log.items, (e) => ({ id: e.userId })) });
  } catch (err) { next(err); }
});
