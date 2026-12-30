// Shared by the bot-flow route tests (versions, duplicate): a real SQLite database with the migrations, and the
// bots router on a local port. Not a test file itself (no .test.ts), so the runner does not pick it up.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express, { type Router } from 'express';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '../generated/prisma/client.js';
import { botRoutes } from './bots.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import { encrypt } from '../utils/crypto.js';
import { migrationNames } from '../db-migrate.js';

/**
 * Server config 1 and a bot operator (user 2) with access to every virtual server of it.
 * `before`: apply only the migrations before the first one whose name matches it.
 */
export function freshDatabase(file: string, before?: RegExp): DatabaseSync {
  const db = new DatabaseSync(file);
  const dir = path.resolve('prisma/migrations');
  db.exec('CREATE TABLE _prisma_migrations (migration_name TEXT, finished_at TEXT, rolled_back_at TEXT)');
  const names = migrationNames();
  const stop = before ? names.findIndex((n) => before.test(n)) : -1;
  for (const m of stop >= 0 ? names.slice(0, stop) : names) {
    db.exec(fs.readFileSync(path.join(dir, m, 'migration.sql'), 'utf8'));
    db.prepare("INSERT INTO _prisma_migrations VALUES (?, '2026-01-01', NULL)").run(m);
  }
  db.prepare("INSERT INTO TsServerConfig (id, name, host, webqueryPort, apiKey, updatedAt) VALUES (1, 'Test', '127.0.0.1', 10080, ?, '2026-01-01')").run(encrypt('k'));
  db.prepare("INSERT INTO User (id, username, displayName, role, updatedAt) VALUES (2, 'testbotop', 'Bot Op', 'bot-operator', '2026-01-01')").run();
  db.prepare('INSERT INTO UserServerAccess (userId, serverConfigId, allVirtualServers) VALUES (2, 1, 1)').run();
  return db;
}

const BOT_ROUTES = { path: 'bots', router: botRoutes };

/**
 * Runs `body` against the bots router on a fresh database. `send(..., op)` calls as the bot operator, otherwise as the admin.
 * `setup` gets the raw database before Prisma opens it.
 * `routes` mounts another router instead (path under /api, router, extra app.locals); a `:configId` or `:sid` in the path is 1.
 */
export async function withBotRoutes(
  body: (ctx: { prisma: PrismaClient; send: (method: string, url: string, body?: unknown, op?: boolean) => Promise<{ status: number; body: any }> }) => Promise<void>,
  setup?: (db: DatabaseSync) => void,
  routes: { path: string; router: Router; locals?: Record<string, unknown> } = BOT_ROUTES,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-bot-routes-'));
  const dbFile = path.join(dir, 'ts6webui.db');
  const db = freshDatabase(dbFile);
  setup?.(db);
  db.close();
  const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbFile}` }) });
  let server: http.Server | undefined;
  try {
    const app = express();
    app.disable('x-powered-by');
    app.use(express.json());
    Object.assign(app.locals, { prisma }, routes.locals);
    app.use((req, _res, next) => {
      (req as any).user = req.headers['x-role'] === 'op' ? { id: 2, username: 'testbotop', role: 'bot-operator' } : { id: 1, username: 'testadmin', role: 'admin' };
      next();
    });
    app.use(`/api/${routes.path}`, routes.router);
    app.use(errorHandler);
    server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/${routes.path.replace(/:\w+/g, '1')}`;
    const send = async (method: string, url: string, payload?: unknown, op = false) => {
      const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(op && { 'x-role': 'op' }) }, body: payload === undefined ? undefined : JSON.stringify(payload) });
      return { status: res.status, body: (res.status === 204 ? null : await res.json()) as any };
    };
    await body({ prisma, send });
  } finally {
    if (server) await new Promise((r) => server!.close(r));
    await prisma.$disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
