// Cancel, run again, time budget, missing variables and webhook replays (#701): the engine and the bots router on a real database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PrismaClient } from '../generated/prisma/client.js';
import { TSApiError } from '../middleware/error-handler.js';
import { withBotRoutes } from '../routes/bot-routes.test-helpers.js';
import { botRoutes } from '../routes/bots.routes.js';
import { pruneBotLogs } from '../utils/bot-log-retention.js';
import { BotEngine } from './engine.js';

// Flows in the editor format, the way the editor stores them.
const n = (id: string, type: string, config: any = {}) => ({ id, type, label: id, config, x: 0, y: 0 });
const e = (source: string, target: string, sourcePort = 'out') => ({ id: `${source}-${target}-${sourcePort}`, source, sourcePort, target, targetPort: 'in' });
/** trigger -> nodes one after another; `extra` nodes hang on the output named (default: the last node's error output). */
function chain(nodes: any[], trigger = n('t', 'trigger_webhook', { path: 'x', secret: 's3cret' }), extra: { node: any; from: string; port: string }[] = []) {
  const all = [trigger, ...nodes];
  return { nodes: [...all, ...extra.map((x) => x.node)], edges: [...all.slice(1).map((x, i) => e(all[i].id, x.id)), ...extra.map((x) => e(x.from, x.node.id, x.port))] };
}
const log = (id: string, message = id) => n(id, 'log', { message });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One "backend process" on the shared database; `answer` stands in for TeamSpeak. */
function startEngine(prisma: PrismaClient, answer: (cmd: string, params: any) => unknown = () => []) {
  const sent: { cmd: string; params: any }[] = [];
  const send = async (_sid: number, cmd: string, params: any = {}) => { sent.push({ cmd, params }); return (await answer(cmd, params)) ?? []; };
  const engine = new BotEngine(prisma, { getBotClient: () => ({ execute: send, executePost: send }), tryGetClient: () => undefined } as any, { clients: new Set() } as any, {} as any) as any;
  // The requests here go to this test's own listener.
  engine.flowRunner.ssrf = { validateUrl: async () => ({ valid: true }), axiosOptions: {} };
  return { engine, sent };
}

async function addFlow(prisma: PrismaClient, engine: any, flowData: unknown, data: object = {}): Promise<number> {
  const { id } = await prisma.botFlow.create({ data: { name: 'F', serverConfigId: 1, virtualServerId: 1, enabled: true, flowData: JSON.stringify(flowData), ...data } });
  await engine.enableFlow(id);
  return id;
}

async function until<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, what: string): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const v = await read();
    if (ok(v)) return v;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Starts the flow and returns the new execution once it is in `status`. */
async function fire(prisma: PrismaClient, engine: any, flowId: number, status: string, event: Record<string, string> = { clid: '7' }) {
  const last = (await prisma.botExecution.findFirst({ orderBy: { id: 'desc' } }))?.id ?? 0;
  assert.equal(engine.executeFlow(engine.flows.get(flowId), 't', 'webhook', event), true);
  return (await until(() => prisma.botExecution.findFirst({ where: { id: { gt: last } } }), (x) => x?.status === status, `an execution ${status}`))!;
}
const row = (prisma: PrismaClient, id: number) => prisma.botExecution.findUniqueOrThrow({ where: { id } });
const messages = async (prisma: PrismaClient, executionId: number) => (await prisma.botExecutionLog.findMany({ where: { executionId }, orderBy: { id: 'asc' } })).map((l) => l.message);

/** An HTTP server that takes requests and never answers; `closed` counts the connections the other side gave up. */
async function silentServer() {
  const seen = { requests: 0, closed: 0 };
  const server = http.createServer((req) => { seen.requests++; req.socket.on('close', () => { seen.closed++; }); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, close: () => { server.closeAllConnections(); server.close(); } };
}

/** `body` with the bots router and an engine on it. */
const withEngine = (
  body: (ctx: { prisma: PrismaClient; engine: any; sent: { cmd: string; params: any }[]; send: Parameters<Parameters<typeof withBotRoutes>[0]>[0]['send'] }) => Promise<void>,
  answer?: (cmd: string, params: any) => unknown,
) => {
  let engine: any;
  const botEngine = Object.fromEntries(['cancelExecution', 'rerunExecution', 'reloadFlow', 'disableFlow', 'enableFlow', 'testFlow'].map((m) => [m, (...args: any[]) => engine[m](...args)]));
  return withBotRoutes(async ({ prisma, send }) => {
    const started = startEngine(prisma, answer);
    engine = started.engine;
    try { await body({ prisma, engine, sent: started.sent, send }); } finally { await engine.stop(); }
  }, undefined, { path: 'bots', router: botRoutes, locals: { botEngine } });
};

test('cancel: a request that hangs is aborted at once, the log names who and the node, nothing after it runs', async () => {
  const srv = await silentServer();
  try {
    await withEngine(async ({ prisma, engine, send }) => {
      const flow = await addFlow(prisma, engine, chain([n('ask', 'action_httpRequest', { url: srv.url, method: 'GET' }), log('after')], undefined, [{ node: log('onError'), from: 'ask', port: 'error' }]));
      const x = await fire(prisma, engine, flow, 'running');
      await until(() => srv.seen.requests, (c) => c === 1, 'the request');
      const started = Date.now();
      const res = await send('POST', `/${flow}/executions/${x.id}/cancel`, {}, true);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      await until(() => srv.seen.closed, (c) => c === 1, 'the closed connection');
      await until(() => engine.executionCounts.size, (c) => c === 0, 'the end of the run');
      assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
      const after = await row(prisma, x.id);
      assert.deepEqual([after.status, after.error], ['cancelled', "Cancelled by testbotop, at node 'ask'"]);
      assert.ok(after.endedAt);
      const said = await messages(prisma, x.id);
      assert.equal(said.at(-1), "Cancelled by testbotop, at node 'ask'");
      assert.equal(said.some((m) => /failed|after|onError/.test(m)), false, said.join('\n'));
      // A second click, and a click on one of another flow.
      assert.deepEqual([(await send('POST', `/${flow}/executions/${x.id}/cancel`)).body.code, (await send('POST', `/${flow}/executions/999/cancel`)).status], ['EXECUTION_ENDED', 404]);
      const other = await addFlow(prisma, engine, chain([log('b')]));
      assert.equal((await send('POST', `/${other}/executions/${x.id}/cancel`)).status, 404);
    });
  } finally { srv.close(); }
});

test('a flow switched off while TeamSpeak answers: that command counts, no further one is sent; a save lets the run go on', async () => {
  let release = () => {};
  const answer = (cmd: string) => (cmd === 'clientkick' ? new Promise<void>((r) => { release = r; }) : []);
  await withEngine(async ({ prisma, engine, sent, send }) => {
    const flowData = chain([n('kick', 'action_kick', { reasonid: 5 }), n('poke', 'action_poke', { message: 'x' })]);
    const flow = await addFlow(prisma, engine, flowData);
    const off = await fire(prisma, engine, flow, 'running');
    await until(() => sent.length, (c) => c === 1, 'the kick');
    await engine.disableFlow(flow);
    release();
    await until(() => engine.executionCounts.size, (c) => c === 0, 'the end of the run');
    assert.deepEqual(sent.map((c) => c.cmd), ['clientkick']);
    assert.deepEqual([(await row(prisma, off.id)).status, (await row(prisma, off.id)).error], ['cancelled', "Cancelled: the flow was switched off, at node 'kick'"]);

    await engine.enableFlow(flow);
    const saved = await fire(prisma, engine, flow, 'running');
    await until(() => sent.length, (c) => c === 2, 'the second kick');
    assert.equal((await send('PUT', `/${flow}`, { name: 'G', flowData })).status, 200);
    release();
    await until(() => row(prisma, saved.id), (r) => r.status === 'completed', 'the end of the saved one');
    assert.equal(sent.at(-1)!.cmd, 'clientpoke');
  }, answer);
});

test('a bulk action stops between two clients, and a created channel is still left', async () => {
  let engineRef: any; let flowId = 0; let at = '1';
  const answer = async (cmd: string, p: any) => {
    if (cmd === 'whoami') return [{ client_id: 'q', client_channel_id: at }];
    if (cmd === 'channelcreate') { at = '50'; return [{ cid: '50' }]; }
    if (cmd === 'clientmove' && p.clid === 'q') { at = p.cid; return []; }
    if (cmd === 'servergroupclientlist') return [{ cldbid: '1' }, { cldbid: '2' }, { cldbid: '3' }];
    if (cmd === 'clientlist') return ['1', '2', '3'].map((clid) => ({ clid, client_type: '0', client_database_id: clid }));
    if (cmd === 'clientpoke' && p.clid === '1') await engineRef.disableFlow(flowId);
    return [];
  };
  await withEngine(async ({ prisma, engine, sent }) => {
    engineRef = engine;
    flowId = await addFlow(prisma, engine, chain([n('room', 'action_channelCreate', { channel_name: 'r' }), n('all', 'action_pokeGroup', { groupId: '6', message: 'hi' }), log('after')]));
    const x = await fire(prisma, engine, flowId, 'cancelled');
    await until(() => engine.executionCounts.size, (c) => c === 0, 'the end of the run');
    assert.deepEqual(sent.filter((c) => c.cmd === 'clientpoke').map((c) => c.params.clid), ['1']);
    assert.equal(at, '1', 'the query client is back');
    assert.equal((await messages(prisma, x.id)).includes('after'), false);
  }, answer);
});

test('waiting executions: cancel ends a Delay and an open approval, one that has ended stays as it is', async () => {
  await withEngine(async ({ prisma, engine, sent, send }) => {
    const delayed = await addFlow(prisma, engine, chain([n('wait', 'delay', { delay: 60_000 }), log('after')]));
    const a = await fire(prisma, engine, delayed, 'waiting');
    assert.equal((await send('POST', `/${delayed}/executions/${a.id}/cancel`)).status, 200);
    assert.equal((await row(prisma, a.id)).error, "Cancelled by testadmin, at node 'wait'");
    await until(() => engine.executionCounts.size, (c) => c === 0, 'the cut wait');

    const asks = await addFlow(prisma, engine, { ...chain([n('ask', 'approval', { text: 'ok?', timeoutMinutes: 60 })]), nodes: [...chain([n('ask', 'approval', { text: 'ok?', timeoutMinutes: 60 })]).nodes, n('kick', 'action_kick')], edges: [e('t', 'ask'), e('ask', 'kick', 'approved')] });
    const b = await fire(prisma, engine, asks, 'awaiting_approval');
    const approval = await prisma.flowApproval.findFirstOrThrow({ where: { executionId: b.id } });
    assert.equal((await send('POST', `/${asks}/executions/${b.id}/cancel`)).status, 200);
    const lapsed = await prisma.flowApproval.findUniqueOrThrow({ where: { id: approval.id } });
    assert.deepEqual([lapsed.status, lapsed.decidedBy, (await row(prisma, b.id)).error], ['cancelled', 'testadmin', "Cancelled by testadmin, at node 'ask'"]);
    assert.equal(await engine.decideApproval(approval.id, 'approved', 'mod'), 'cancelled');
    // Switched off: the open approval lapses at once as well.
    const c = await fire(prisma, engine, asks, 'awaiting_approval');
    await engine.disableFlow(asks);
    assert.equal((await row(prisma, c.id)).status, 'cancelled');
    assert.equal(await prisma.flowApproval.count({ where: { status: 'pending' } }), 0);
    assert.equal(sent.length, 0);

    const plain = await addFlow(prisma, engine, chain([log('x')]));
    const done = await fire(prisma, engine, plain, 'completed');
    assert.equal((await send('POST', `/${plain}/executions/${done.id}/cancel`)).status, 409);
    assert.equal((await row(prisma, done.id)).status, 'completed');
  });
});

test('time budget: a hanging request and a Delay end at the total limit, not at their own', async () => {
  const srv = await silentServer();
  try {
    await withEngine(async ({ prisma, engine }) => {
      engine.flowRunner.maxRuntimeMs = 400;
      for (const node of [n('slow', 'action_httpRequest', { url: srv.url, method: 'GET' }), n('slow', 'delay', { delay: 5000 })]) {
        const flow = await addFlow(prisma, engine, chain([node, log('after')], undefined, node.type === 'delay' ? [] : [{ node: log('onError'), from: 'slow', port: 'error' }]));
        const started = Date.now();
        const x = await fire(prisma, engine, flow, 'failed');
        assert.ok(Date.now() - started >= 380 && Date.now() - started < 1000, `${node.type}: ${Date.now() - started} ms`);
        assert.match(x.error!, /^Time limit/);
        assert.equal((await messages(prisma, x.id)).some((m) => m === 'after' || m === 'onError'), false);
      }
    });
  } finally { srv.close(); }
});

test('missing variables: off they are empty as ever; on the run ends before the action, naming node and variable', async () => {
  await withEngine(async ({ prisma, engine, sent, send }) => {
    const poke = (message: string) => n('poke', 'action_poke', { message });
    const strict = { strictVariables: true };
    /** The execution of `nodes` with the switch on; `sent` only what it sent. */
    const run = async (nodes: any[], status: string, extra: Parameters<typeof chain>[2] = [], data: object = strict) => {
      sent.length = 0;
      const flow = await addFlow(prisma, engine, chain(nodes, undefined, extra), data);
      await prisma.botVariable.create({ data: { flowId: flow, name: 'empty', value: '', scope: 'flow', type: 'text' } });
      return fire(prisma, engine, flow, status);
    };

    assert.equal((await run([poke('hi {{var.typo}}!')], 'completed', [], {})).error, null);
    assert.deepEqual(sent.map((c) => c.params.msg), ['hi !']);

    const on = await run([poke('hi {{var.typo}}!')], 'failed', [{ node: log('onError'), from: 'poke', port: 'error' }]);
    assert.equal(on.error, "Missing variable var.typo at node 'poke': the flow has no such variable");
    assert.equal(sent.length, 0);
    assert.equal((await messages(prisma, on.id)).includes('onError'), false, 'no error output takes it');

    // There, but empty: no error. The same for what the trigger sent empty.
    await run([poke('[{{var.empty}}]')], 'completed');
    assert.deepEqual(sent.map((c) => c.params.msg), ['[]']);

    const bad: [any, RegExp][] = [
      [poke('{{event.webhook_boddy}}'), /^Missing variable event\.webhook_boddy at node 'poke'/],
      [poke('{{global.nope}}'), /^Missing variable global\.nope/],
      [poke('{{temp.never}}'), /^Missing variable temp\.never .*nothing in this run has set it/],
      [poke('{{evnt.clid}}'), /^Missing variable evnt\.clid .*a placeholder starts with/],
      [poke('{{time.houres}}'), /^Missing variable time\.houres/],
      [n('if', 'condition', { expression: 'var.typo == 1' }), /^Missing variable var\.typo at node 'if'/],
      [n('if', 'condition', { expression: 'typo == 1' }), /^Missing variable typo at node 'if'/],
      [n('get', 'variable', { operation: 'get', name: 'typo', storeAs: 'v' }), /^Missing variable var\.typo at node 'get'/],
      [n('each', 'loop', { arrayVariable: 'typo', itemVariable: 'i' }), /^Missing variable temp\.typo at node 'each'/],
    ];
    for (const [node, expected] of bad) assert.match((await run([node], 'failed')).error!, expected);
    const good = ['var.empty == ""', '1 == 2 and var.typo == 1', 'event.clid == 7'];
    for (const expression of good) await run([n('if', 'condition', { expression })], 'completed');
    await run([poke('{{temp.lastError}}{{temp.attempts}}')], 'completed');

    // In a subflow the switch of the calling flow counts; the Call node's error output does not take it.
    const sub = await prisma.botFlow.create({ data: { name: 'Sub', kind: 'subflow', serverConfigId: 1, virtualServerId: 1, flowData: JSON.stringify({
      nodes: [n('start', 'subflow_start', { params: [{ name: 'p', type: 'text' }] }), n('in', 'log', { message: '{{event.p}}{{event.q}}' }), n('exit', 'subflow_exit', { name: 'Done' })], edges: [e('start', 'in'), e('in', 'exit')],
    }) } });
    const inSub = await run([n('call', 'subflow_call', { subflowId: sub.id, params: { p: '' } })], 'failed', [{ node: log('onError'), from: 'call', port: 'error' }]);
    assert.match(inSub.error!, /^Missing variable event\.q at node 'in' of subflow 'Sub'/);

    // The switch is saved like the other settings, copied with the flow, and a test follows it.
    const flow = await addFlow(prisma, engine, chain([poke('{{var.typo}}')]));
    assert.equal((await send('PUT', `/${flow}`, { strictVariables: 'yes' })).status, 400);
    assert.equal((await send('PUT', `/${flow}`, { strictVariables: true })).status, 200);
    assert.equal(engine.flows.get(flow).strictVariables, true);
    const copy = await send('POST', `/${flow}/duplicate`, { name: 'Copy' });
    assert.equal((await prisma.botFlow.findUniqueOrThrow({ where: { id: copy.body.id } })).strictVariables, true, JSON.stringify(copy.body));
    const flowData = JSON.parse((await prisma.botFlow.findUniqueOrThrow({ where: { id: flow } })).flowData);
    assert.match((await send('POST', `/${flow}/test`, { flowData, event: {} })).body.error, /^Missing variable var\.typo/);
    assert.equal((await send('POST', `/${flow}/test`, { flowData, event: {}, strictVariables: false })).body.status, 'completed');
  });
});

test('a signed webhook call is accepted once, in any spelling, also by the next process; forgotten when out of date', async () => {
  await withEngine(async ({ prisma, engine }) => {
    const flow = await addFlow(prisma, engine, chain([log('x')]));
    const call = async (eng: any, signature: string, timestamp: string) => {
      const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, set() { return this; }, json() { return this; } };
      await eng.handleWebhookRequest({ params: { path: ['x'] }, method: 'POST', headers: { 'x-webhook-signature': signature, 'x-webhook-timestamp': timestamp }, query: {}, body: {}, rawBody: Buffer.from('{}') }, res);
      return res.statusCode;
    };
    const sign = (ts: string) => 'sha256=' + createHmac('sha256', 's3cret').update(`${ts}.{}`).digest('hex');
    const ts = String(Math.floor(Date.now() / 1000));
    assert.equal(await call(engine, sign(ts), ts), 200);
    assert.equal(await call(engine, sign(ts), ts), 404);
    assert.equal(await call(engine, 'sha256=' + sign(ts).slice(7).toUpperCase(), ts), 404);
    // Two at the same moment: one of them.
    const next = String(Number(ts) + 1);
    assert.deepEqual((await Promise.all([call(engine, sign(next), next), call(engine, sign(next), next)])).sort(), [200, 404]);

    const restarted = startEngine(prisma).engine;
    await restarted.enableFlow(flow);
    assert.equal(await call(restarted, sign(ts), ts), 404, 'still known after a restart');
    const third = String(Number(ts) + 2);
    assert.equal(await call(restarted, sign(third), third), 200, 'a new one is accepted');
    await restarted.stop();

    await prisma.usedWebhookSignature.updateMany({ where: { key: { endsWith: sign(ts) } }, data: { expiresAt: new Date(Date.now() - 1) } });
    await pruneBotLogs(prisma);
    assert.equal(await prisma.usedWebhookSignature.count(), 2);
  });
});

test('run again: same trigger data from the start, linked to the old one; refused with the reason where it may not', async () => {
  let online: Record<string, any> | null = { client_unique_identifier: 'uid-bob', client_nickname: 'Bob' };
  const answer = (cmd: string) => {
    if (cmd === 'clientkick') throw new TSApiError(2568, 'insufficient client permissions');
    if (cmd === 'clientinfo') { if (!online) throw new TSApiError(512, 'invalid clientID'); return [online]; }
    return [];
  };
  await withEngine(async ({ prisma, engine, sent, send }) => {
    const flow = await addFlow(prisma, engine, chain([n('poke', 'action_poke', { message: 'hi {{event.client_nickname}}' }), n('kick', 'action_kick', { reasonid: 5 })]));
    const event = { clid: '7', client_unique_identifier: 'uid-bob', client_nickname: 'Bob' };
    const failed = await fire(prisma, engine, flow, 'failed', event);
    assert.equal(failed.triggerNodeId, 't');
    const rerun = (id = failed.id, f = flow) => send('POST', `/${f}/executions/${id}/rerun`, {}, true);

    assert.equal((await rerun()).status, 202);
    const again = (await until(() => prisma.botExecution.findFirst({ where: { rerunOf: failed.id } }), (x) => x?.status === 'failed', 'the new one'))!;
    assert.deepEqual([JSON.parse(again.triggerData!), again.triggeredBy], [event, 'webhook']);
    assert.match((await messages(prisma, again.id))[0], new RegExp(`started again by testbotop with the trigger data of execution #${failed.id} `));
    assert.deepEqual(sent.filter((c) => c.cmd === 'clientpoke').map((c) => c.params.msg), ['hi Bob', 'hi Bob']);

    const count = () => prisma.botExecution.count();
    const before = await count();
    // The id is somebody else's by now.
    online = { client_unique_identifier: 'uid-eve', client_nickname: 'Eve' };
    const other = await rerun();
    assert.deepEqual([other.status, other.body.code], [409, 'RERUN_OTHER_CLIENT']);
    assert.match(other.body.error, /belongs to "Eve" by now/);
    // Known by the database id alone.
    online = { client_database_id: '12', client_nickname: 'Eve' };
    const byDbId = await prisma.botExecution.create({ data: { flowId: flow, triggeredBy: 'webhook', status: 'interrupted', triggerNodeId: 't', triggerData: JSON.stringify({ clid: '7', client_database_id: '11' }) } });
    assert.equal((await rerun(byDbId.id)).body.code, 'RERUN_OTHER_CLIENT');
    const byInvoker = await prisma.botExecution.create({ data: { flowId: flow, triggeredBy: 'webhook', status: 'cancelled', triggerNodeId: 't', triggerData: JSON.stringify({ invokerid: '7', invokeruid: 'uid-bob' }) } });
    assert.equal((await rerun(byInvoker.id)).body.code, 'RERUN_OTHER_CLIENT');
    assert.equal(await count(), before + 2, 'none was started');

    // Nobody has the id: nothing to protect. An old row without its trigger node: the flow has only one.
    online = null;
    await prisma.botExecution.update({ where: { id: failed.id }, data: { triggerNodeId: null } });
    assert.equal((await rerun()).status, 202);
    await until(() => engine.executionCounts.size, (c) => c === 0, 'its end');
    await prisma.botExecution.update({ where: { id: failed.id }, data: { triggerNodeId: 'gone' } });
    assert.equal((await rerun()).body.code, 'RERUN_TRIGGER_GONE');
    await prisma.botExecution.update({ where: { id: failed.id }, data: { triggerNodeId: 't' } });

    engine.setMaxConcurrentPerFlow(0);
    assert.equal((await rerun()).body.code, 'RERUN_BUSY');
    assert.equal(await prisma.botExecution.count({ where: { status: 'dropped' } }), 0);
    engine.setMaxConcurrentPerFlow(5);

    const plain = await addFlow(prisma, engine, chain([log('x')]));
    const done = await fire(prisma, engine, plain, 'completed');
    assert.equal((await rerun(done.id, plain)).body.code, 'RERUN_STATUS');
    assert.equal((await rerun(failed.id, plain)).status, 404);
    await engine.disableFlow(flow);
    assert.equal((await rerun()).body.code, 'RERUN_FLOW_OFF');
  }, answer);
});
