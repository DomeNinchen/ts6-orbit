import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '../generated/prisma/client.js';
import { BotEngine } from './engine.js';
import { FlowRunner, APPROVAL_NOT_TAIL } from './flow-runner.js';
import { normalizeFlowData } from './normalize-flow.js';
import { flowApprovalRoutes } from '../routes/flow-approvals.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import { encrypt } from '../utils/crypto.js';
import { migrationNames } from '../db-migrate.js';

// Approval node (#49): the run waits in the database until someone decides or the time is up, then
// goes on at 'approved', 'rejected' or 'expired' - also after a backend restart, and only once.

function freshDatabase(file: string): void {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE _prisma_migrations (migration_name TEXT, finished_at TEXT, rolled_back_at TEXT)');
  for (const m of migrationNames()) {
    db.exec(fs.readFileSync(path.join(path.resolve('prisma/migrations'), m, 'migration.sql'), 'utf8'));
    db.prepare("INSERT INTO _prisma_migrations VALUES (?, '2026-01-01', NULL)").run(m);
  }
  db.prepare("INSERT INTO TsServerConfig (id, name, host, webqueryPort, apiKey, updatedAt) VALUES (1, 'Test', '127.0.0.1', 10080, ?, '2026-01-01')").run(encrypt('k'));
  // A moderator and a viewer with access to server 1, a moderator without any.
  db.prepare("INSERT INTO User (id, username, displayName, role, updatedAt) VALUES (3, 'mod', 'Mod', 'moderator', '2026-01-01'), (4, 'view', 'View', 'viewer', '2026-01-01'), (5, 'outsider', 'Out', 'moderator', '2026-01-01')").run();
  db.prepare('INSERT INTO UserServerAccess (userId, serverConfigId, allVirtualServers) VALUES (3, 1, 1), (4, 1, 1)').run();
  db.close();
}

/** Webhook trigger -> Approval -> kick on 'approved', poke on 'rejected', log on 'expired'. */
function approvalFlow(approval: Record<string, unknown> = {}, extraTriggerEdge = false) {
  const nodes: any[] = [
    { id: 't', type: 'trigger_webhook', label: 'Hook', config: { path: 'x' }, x: 0, y: 0 },
    { id: 'a', type: 'approval', label: 'Ask', config: { text: 'Kick {{event.client_nickname}}?', timeoutMinutes: 60, ...approval }, x: 0, y: 0 },
    { id: 'k', type: 'action_kick', label: 'Kick', config: { reasonid: 5, reason: 'bye {{event.client_nickname}}' }, x: 0, y: 0 },
    { id: 'p', type: 'action_poke', label: 'Poke', config: { message: 'not kicked' }, x: 0, y: 0 },
    { id: 'l', type: 'log', label: 'Log', config: { message: 'EXPIRED' }, x: 0, y: 0 },
  ];
  const edges: any[] = [
    { id: 'e1', source: 't', sourcePort: 'out', target: 'a' },
    { id: 'e2', source: 'a', sourcePort: 'approved', target: 'k' },
    { id: 'e3', source: 'a', sourcePort: 'rejected', target: 'p' },
    { id: 'e4', source: 'a', sourcePort: 'expired', target: 'l' },
  ];
  // A second branch after the approval's: the approval is no longer the last thing the run waits on.
  if (extraTriggerEdge) edges.push({ id: 'e5', source: 't', sourcePort: 'out', target: 'l' });
  return { nodes, edges };
}

/** One "backend process": an engine on the shared database, with a query client that records what it was asked. */
function startEngine(prisma: PrismaClient) {
  const calls: { cmd: string; params: any }[] = [];
  const client = {
    execute: async () => [],
    executePost: async (_sid: number, cmd: string, params: any) => {
      calls.push({ cmd, params });
      if (cmd === 'servergroupclientlist') return [{ cldbid: '11' }, { cldbid: '12' }];
      if (cmd === 'clientlist') return [{ clid: '31', client_database_id: '11', client_type: '0' }, { clid: '32', client_database_id: '12', client_type: '1' }];
      return [];
    },
  };
  const engine = new BotEngine(prisma, { getBotClient: () => client, tryGetClient: () => undefined } as any, { clients: new Set() } as any, {} as any) as any;
  return { engine, calls };
}

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const v = await read();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function withDb(fn: (prisma: PrismaClient) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-approval-'));
  const file = path.join(dir, 'ts6webui.db');
  freshDatabase(file);
  const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });
  try { await fn(prisma); } finally { await prisma.$disconnect(); }
}

async function createFlow(prisma: PrismaClient, flowData: unknown, enabled = true): Promise<number> {
  const f = await prisma.botFlow.create({ data: { name: 'Kick guard', serverConfigId: 1, virtualServerId: 1, enabled, flowData: JSON.stringify(flowData) } });
  return f.id;
}

/** Fires the webhook trigger and waits until the run sits at the approval; returns the approval. */
async function fireAndWait(prisma: PrismaClient, engine: any, flowId: number) {
  const flow = engine.flows.get(flowId);
  // Only an approval this run asked for: an earlier run of the flow may still be waiting.
  const before = (await prisma.flowApproval.findFirst({ orderBy: { id: 'desc' } }))?.id ?? 0;
  assert.equal(engine.executeFlow(flow, 't', 'webhook', { clid: '7', client_nickname: 'Bob' }), true);
  return until(() => prisma.flowApproval.findFirst({ where: { flowId, id: { gt: before } }, include: { execution: true } }), (a) => a?.execution.status === 'awaiting_approval', 'the approval');
}

const execution = (prisma: PrismaClient, id: number, status: string) =>
  until(() => prisma.botExecution.findUnique({ where: { id } }), (e) => e?.status === status, `execution ${status}`);

test('approved: the run goes on at "approved", once; what was asked shows the action with its values', async () => {
  await withDb(async (prisma) => {
    const { engine, calls } = startEngine(prisma);
    const flowId = await createFlow(prisma, approvalFlow({ notifyGroupIds: '6', notifyMode: 'poke' }));
    await engine.enableFlow(flowId);
    const a = await fireAndWait(prisma, engine, flowId);

    // Nothing ran yet but the notification: a poke to the online voice member of group 6 only.
    assert.deepEqual(calls.filter((c) => c.cmd === 'clientpoke').map((c) => [c.params.clid, c.params.msg]), [['31', `Approval #${a!.id} waiting: Kick guard - Kick Bob?`]]);
    assert.equal(calls.some((c) => c.cmd === 'clientkick'), false);
    // The waiting run holds no concurrency slot.
    assert.equal(engine.executionCounts.get(flowId), undefined);
    const ctx = JSON.parse(a!.context);
    assert.equal(ctx.text, 'Kick Bob?');
    assert.deepEqual(ctx.actions, [{ label: 'Kick', actionType: 'kick', fields: { reasonId: '5', reasonMsg: 'bye Bob' } }]);
    assert.equal(ctx.eventData.client_nickname, 'Bob');

    assert.equal(await engine.decideApproval(a!.id, 'approved', 'mod'), 'ok');
    await execution(prisma, a!.executionId, 'completed');
    assert.deepEqual(calls.filter((c) => c.cmd === 'clientkick').map((c) => [c.params.clid, c.params.reasonmsg]), [['7', 'bye Bob']]);
    assert.equal(calls.some((c) => c.cmd === 'clientpoke' && c.params.msg === 'not kicked'), false);
    const after = await prisma.flowApproval.findUnique({ where: { id: a!.id } });
    assert.equal(after!.status, 'approved');
    assert.equal(after!.decidedBy, 'mod');

    // A second decision, either way, does nothing.
    assert.equal(await engine.decideApproval(a!.id, 'approved', 'other'), 'gone');
    assert.equal(await engine.decideApproval(a!.id, 'rejected', 'other'), 'gone');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(calls.filter((c) => c.cmd === 'clientkick').length, 1);
  });
});

test('two decisions at the same moment: only one goes on', async () => {
  await withDb(async (prisma) => {
    const { engine, calls } = startEngine(prisma);
    const flowId = await createFlow(prisma, approvalFlow());
    await engine.enableFlow(flowId);
    const a = await fireAndWait(prisma, engine, flowId);
    const results = await Promise.all([engine.decideApproval(a!.id, 'approved', 'one'), engine.decideApproval(a!.id, 'rejected', 'two')]);
    assert.deepEqual([...results].sort(), ['gone', 'ok']);
    await execution(prisma, a!.executionId, 'completed');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(calls.filter((c) => c.cmd === 'clientkick' || (c.cmd === 'clientpoke' && c.params.msg === 'not kicked')).length, 1);
  });
});

test('rejected: the run goes on at "rejected", the critical action never runs', async () => {
  await withDb(async (prisma) => {
    const { engine, calls } = startEngine(prisma);
    const flowId = await createFlow(prisma, approvalFlow());
    await engine.enableFlow(flowId);
    const a = await fireAndWait(prisma, engine, flowId);
    assert.equal(await engine.decideApproval(a!.id, 'rejected', 'mod'), 'ok');
    await execution(prisma, a!.executionId, 'completed');
    assert.equal(calls.some((c) => c.cmd === 'clientkick'), false);
    assert.deepEqual(calls.filter((c) => c.cmd === 'clientpoke').map((c) => c.params.msg), ['not kicked']);
    assert.equal((await prisma.flowApproval.findUnique({ where: { id: a!.id } }))!.status, 'rejected');
  });
});

test('expired: at the expiry the run goes on at "expired"; a late decision is refused', async () => {
  await withDb(async (prisma) => {
    const { engine, calls } = startEngine(prisma);
    const flowId = await createFlow(prisma, approvalFlow());
    await engine.enableFlow(flowId);
    const a = await fireAndWait(prisma, engine, flowId);
    await engine.expireApprovals();
    assert.equal((await prisma.flowApproval.findUnique({ where: { id: a!.id } }))!.status, 'pending', 'not due yet');

    await prisma.flowApproval.update({ where: { id: a!.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    // A person clicking after the time is up does not win over the expiry.
    assert.equal(await engine.decideApproval(a!.id, 'approved', 'mod'), 'gone');
    await engine.expireApprovals();
    await execution(prisma, a!.executionId, 'completed');
    const after = await prisma.flowApproval.findUnique({ where: { id: a!.id } });
    assert.deepEqual([after!.status, after!.decidedBy], ['expired', 'System']);
    assert.equal(calls.some((c) => c.cmd === 'clientkick'), false);
    const logs = await prisma.botExecutionLog.findMany({ where: { executionId: a!.executionId } });
    assert.ok(logs.some((l) => l.message === 'EXPIRED'));
  });
});

test('a restart while the run waits: the next process goes on with it, and expires what came due while it was down', async () => {
  await withDb(async (prisma) => {
    const first = startEngine(prisma);
    const flowId = await createFlow(prisma, approvalFlow());
    await first.engine.enableFlow(flowId);
    const a = await fireAndWait(prisma, first.engine, flowId);
    const b = await fireAndWait(prisma, first.engine, flowId);
    await first.engine.flowRunner.shutdown(100);
    // Shutdown marks 'running' executions interrupted; the waiting ones stay.
    assert.equal((await prisma.botExecution.findUnique({ where: { id: a!.executionId } }))!.status, 'awaiting_approval');
    // b came due while the backend was down.
    await prisma.flowApproval.update({ where: { id: b!.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });

    const second = startEngine(prisma);
    await second.engine.enableFlow(flowId);
    await second.engine.resumeWaitingExecutions();
    try {
      await execution(prisma, b!.executionId, 'completed');
      assert.equal((await prisma.flowApproval.findUnique({ where: { id: b!.id } }))!.status, 'expired');
      assert.equal(await second.engine.decideApproval(a!.id, 'approved', 'mod'), 'ok');
      await execution(prisma, a!.executionId, 'completed');
      assert.deepEqual(second.calls.filter((c) => c.cmd === 'clientkick').map((c) => c.params.clid), ['7']);
      // The run's temp values came along: the kick's reason was resolved from the stored event data.
      assert.equal(second.calls.find((c) => c.cmd === 'clientkick')!.params.reasonmsg, 'bye Bob');
    } finally { await second.engine.stop(); }
  });
});

test('decided just before a crash, never continued: interrupted at the next start, never run twice', async () => {
  await withDb(async (prisma) => {
    const first = startEngine(prisma);
    const flowId = await createFlow(prisma, approvalFlow());
    await first.engine.enableFlow(flowId);
    const a = await fireAndWait(prisma, first.engine, flowId);
    await prisma.flowApproval.update({ where: { id: a!.id }, data: { status: 'approved', decidedAt: new Date(), decidedBy: 'mod' } });

    const second = startEngine(prisma);
    await second.engine.enableFlow(flowId);
    await second.engine.resumeWaitingExecutions();
    await second.engine.stop();
    const e = await prisma.botExecution.findUnique({ where: { id: a!.executionId } });
    assert.equal(e!.status, 'interrupted');
    assert.equal(second.calls.some((c) => c.cmd === 'clientkick'), false);
  });
});

test('the wait does not count against the time limit; the flow switched off meanwhile cancels the run', async () => {
  await withDb(async (prisma) => {
    const { engine, calls } = startEngine(prisma);
    engine.setMaxRuntimeMinutes(1);
    const flowId = await createFlow(prisma, approvalFlow());
    await engine.enableFlow(flowId);
    const a = await fireAndWait(prisma, engine, flowId);
    // Started and asked 2 minutes ago: twice the limit in total, almost all of it waiting.
    const twoMinAgo = new Date(Date.now() - 120_000);
    await prisma.botExecution.update({ where: { id: a!.executionId }, data: { startedAt: twoMinAgo } });
    await prisma.flowApproval.update({ where: { id: a!.id }, data: { createdAt: twoMinAgo } });
    assert.equal(await engine.decideApproval(a!.id, 'approved', 'mod'), 'ok');
    await execution(prisma, a!.executionId, 'completed');
    assert.equal(calls.filter((c) => c.cmd === 'clientkick').length, 1);

    // Positive control: without the wait taken off, the same run is over the limit.
    const b = await fireAndWait(prisma, engine, flowId);
    await prisma.botExecution.update({ where: { id: b!.executionId }, data: { startedAt: twoMinAgo } });
    assert.equal(await engine.decideApproval(b!.id, 'approved', 'mod'), 'ok');
    const failed = await execution(prisma, b!.executionId, 'failed');
    assert.match(failed!.error!, /Time limit/);

    const c = await fireAndWait(prisma, engine, flowId);
    await engine.disableFlow(flowId);
    assert.equal(await engine.decideApproval(c!.id, 'approved', 'mod'), 'cancelled');
    assert.equal((await prisma.botExecution.findUnique({ where: { id: c!.executionId } }))!.status, 'cancelled');
    assert.equal((await prisma.flowApproval.findUnique({ where: { id: c!.id } }))!.status, 'cancelled');
    assert.equal(calls.filter((c) => c.cmd === 'clientkick').length, 1);
  });
});

test('an Approval node where something else of the run still waits ends the run with an error', async () => {
  await withDb(async (prisma) => {
    const { engine, calls } = startEngine(prisma);
    const flowId = await createFlow(prisma, approvalFlow({}, true));
    await engine.enableFlow(flowId);
    engine.executeFlow(engine.flows.get(flowId), 't', 'webhook', { clid: '7' });
    const e = await until(() => prisma.botExecution.findFirst({ where: { flowId } }), (x) => x?.status === 'failed', 'the failed run');
    assert.equal(e!.error, APPROVAL_NOT_TAIL);
    assert.equal(await prisma.flowApproval.count(), 0);
    assert.equal(calls.some((c) => c.cmd === 'clientkick'), false);
  });
});

test('a flow test asks nobody and goes on at "approved"', async () => {
  const calls: string[] = [];
  const pool = { getBotClient: () => ({ execute: async () => [], executePost: async (_s: number, cmd: string) => { calls.push(cmd); return []; } }) };
  const runner = new FlowRunner({} as any, pool as any, { clients: new Set() } as any);
  const flow = { id: 1, name: 'F', serverConfigId: 1, virtualServerId: 1, flowData: normalizeFlowData(approvalFlow()) };
  const report = await runner.test(flow, 't', 'webhook', { clid: '7', client_nickname: 'Bob' });
  assert.equal(report.status, 'completed');
  const step = report.steps.find((s) => s.nodeId === 'a')!;
  assert.equal(step.branch, 'approved');
  assert.ok(step.effects.some((e: any) => e.kind === 'note' && e.code === 'approvalSimulated'));
  assert.ok(report.steps.some((s) => s.nodeId === 'k'));
  assert.equal(calls.length, 0, 'the kick was only described');
});

test('routes: list and decide need bots.approve, server access and an allowed role; a second decision is 409', async () => {
  await withDb(async (prisma) => {
    const { engine } = startEngine(prisma);
    const open = await createFlow(prisma, approvalFlow());
    const adminsOnly = await createFlow(prisma, approvalFlow({ approverRoles: 'server-admin' }));
    await engine.enableFlow(open);
    await engine.enableFlow(adminsOnly);
    const a = await fireAndWait(prisma, engine, open);
    const b = await fireAndWait(prisma, engine, adminsOnly);

    const app = express();
    app.use(express.json());
    app.locals.prisma = prisma;
    app.locals.botEngine = engine;
    const users: Record<string, any> = {
      admin: { id: 1, username: 'admin', role: 'admin' },
      mod: { id: 3, username: 'mod', role: 'moderator' },
      view: { id: 4, username: 'view', role: 'viewer' },
      outsider: { id: 5, username: 'outsider', role: 'moderator' },
    };
    app.use((req, _res, next) => { (req as any).user = users[String(req.headers['x-user'])]; next(); });
    app.use('/api/bots/approvals', flowApprovalRoutes);
    app.use(errorHandler);
    const server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/bots/approvals`;
      const call = async (user: string, method: string, url = '', body?: unknown) => {
        const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', 'x-user': user }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, body: await res.json() as any };
      };

      // No bots.approve: 403 on both.
      assert.equal((await call('view', 'GET')).status, 403);
      assert.equal((await call('view', 'POST', `/${a!.id}/decide`, { decision: 'approve' })).status, 403);
      // A moderator without access to the server sees none and cannot reach one.
      assert.deepEqual((await call('outsider', 'GET')).body.pending, []);
      assert.equal((await call('outsider', 'POST', `/${a!.id}/decide`, { decision: 'approve' })).status, 404);

      // The moderator sees both, may decide only the one without a role list.
      const list = await call('mod', 'GET');
      assert.equal(list.status, 200);
      assert.deepEqual(list.body.pending.map((x: any) => [x.id, x.mayDecide]), [[b!.id, false], [a!.id, true]]);
      const denied = await call('mod', 'POST', `/${b!.id}/decide`, { decision: 'approve' });
      assert.deepEqual([denied.status, denied.body.code], [403, 'APPROVAL_ROLE']);
      assert.equal((await call('mod', 'POST', `/${a!.id}/decide`, { decision: 'maybe' })).status, 400);

      // Positive: the moderator decides the open one, the admin the restricted one.
      assert.deepEqual(await call('mod', 'POST', `/${a!.id}/decide`, { decision: 'reject' }), { status: 200, body: { status: 'rejected' } });
      assert.deepEqual(await call('admin', 'POST', `/${b!.id}/decide`, { decision: 'approve' }), { status: 200, body: { status: 'approved' } });
      const again = await call('mod', 'POST', `/${a!.id}/decide`, { decision: 'approve' });
      assert.deepEqual([again.status, again.body.code], [409, 'APPROVAL_GONE']);

      await execution(prisma, a!.executionId, 'completed');
      await execution(prisma, b!.executionId, 'completed');
      const after = await call('mod', 'GET');
      assert.deepEqual(after.body.pending, []);
      assert.deepEqual(after.body.recent.map((x: any) => [x.id, x.status, x.decidedBy]), [[b!.id, 'approved', 'admin'], [a!.id, 'rejected', 'mod']]);

      // A busy second server fills the newest 50; ?configId/?sid finds the decided ones of a quiet server again (#596).
      await prisma.tsServerConfig.create({ data: { id: 2, name: 'Busy', host: '127.0.0.1' } });
      const busy = (await prisma.botFlow.create({ data: { name: 'Busy', serverConfigId: 2, virtualServerId: 1, flowData: '{}' } })).id;
      for (let i = 0; i < 51; i++) {
        const { id: executionId } = await prisma.botExecution.create({ data: { flowId: busy, triggeredBy: 'webhook', status: 'completed' } });
        await prisma.flowApproval.create({ data: { flowId: busy, executionId, nodeId: 'a', flowName: 'Busy', triggeredBy: 'webhook', context: '{}', status: i === 50 ? 'pending' : 'approved', expiresAt: new Date() } });
      }
      const servers = (r: any[]) => [...new Set(r.map((x) => x.serverConfigId))];
      assert.deepEqual(servers((await call('admin', 'GET')).body.recent), [2]);
      const quiet = (await call('admin', 'GET', '?configId=1&sid=1')).body;
      assert.deepEqual(quiet.recent.map((x: any) => x.id), [b!.id, a!.id]);
      assert.deepEqual(servers(quiet.pending), [2], 'a pending one of another server is still sent');
      assert.deepEqual((await call('admin', 'GET', '?configId=1&sid=2')).body.recent, []);
      // The server in the query never widens what the caller may see.
      assert.deepEqual((await call('mod', 'GET', '?configId=2')).body, { pending: [], recent: [] });
      assert.deepEqual((await call('outsider', 'GET', '?configId=1&sid=1')).body.recent, []);
      assert.equal((await call('mod', 'GET', '?configId=x')).status, 400);
    } finally { server.close(); }
  });
});
