import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FlowDefinition, FlowNode, FlowTestReport } from '@ts6/common';
import { TSApiError } from '../middleware/error-handler.js';
import { isAlreadyDone, isTransientError, retryWaitMs } from './retry.js';
import { FlowRunner } from './flow-runner.js';
import { normalizeFlowData } from './normalize-flow.js';

const ts = (code: number, transport?: string) => new TSApiError(code, `ts ${code}`, undefined, transport);
const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { isAxiosError: true, response: { status } });
const net = (code: string) => Object.assign(new Error(code), { isAxiosError: true, code });

test('only passing errors count as transient', () => {
  const transient = [ts(524), ts(-1, 'ECONNREFUSED'), ts(-1, 'ETIMEDOUT'), ts(-1, 'ECONNABORTED'), ts(-1, 'ERR_BAD_RESPONSE'),
    http(408), http(429), http(502), http(503), http(504), net('ECONNRESET'), net('ECONNABORTED'), net('EAI_AGAIN')];
  const final = [ts(512), ts(768), ts(2568), ts(3329), ts(1540), ts(-1), ts(-1, 'ENOTFOUND'), ts(-1, 'CERT_HAS_EXPIRED'), ts(-1, 'ERR_BAD_REQUEST'),
    http(400), http(401), http(404), http(500), net('ENOTFOUND'), new Error('Webhook URL blocked: private address'), undefined, 'x'];
  for (const e of transient) assert.equal(isTransientError(e), true, String((e as any).message));
  for (const e of final) assert.equal(isTransientError(e), false, String((e as any)?.message ?? e));
});

test('waits double from 2 s, stop at 60 s, and are at least 5 s after a flood answer', () => {
  assert.deepEqual([2, 3, 4, 5, 8, 20].map((n) => retryWaitMs(n, ts(-1, 'ECONNREFUSED'))), [2000, 4000, 8000, 16000, 60000, 60000]);
  assert.equal(retryWaitMs(2, ts(524)), 5000);
  assert.equal(retryWaitMs(4, ts(524)), 8000);
});

test('normalizer: retryAttempts only on single-step actions, 2..5, capped', () => {
  const data = (type: string, retryAttempts: unknown) => normalizeFlowData({ nodes: [{ id: 'n', type, config: { retryAttempts } }], edges: [] }).nodes[0].data as any;
  assert.equal(data('action_kick', '3').retryAttempts, 3);
  assert.equal(data('action_webhook', 9).retryAttempts, 5);
  assert.equal(data('action_kick', 1).retryAttempts, undefined);
  assert.equal(data('action_kick', 'x').retryAttempts, undefined);
  assert.equal(data('action_afkMover', 3).retryAttempts, undefined);
  assert.equal(data('action_voicePlay', 3).retryAttempts, undefined);
});

// --- In a run: a WebQuery client whose clientkick fails as told, everything else answers ---

const node = (id: string, type: string, data: object): FlowNode => ({ id, type, position: { x: 0, y: 0 }, data: { label: id, ...data } } as any);
/** trigger -> kick (retry) -> poke on success, kick's error output -> message with temp.attempts. */
function kickFlow(retryAttempts?: number): FlowDefinition {
  return {
    nodes: [
      node('t', 'trigger', { triggerType: 'webhook', webhookPath: 'x', method: 'POST' }),
      node('k', 'action', { actionType: 'kick', reasonId: 5, reasonMsg: 'x', retryAttempts }),
      node('ok', 'action', { actionType: 'poke', message: 'ok {{temp.attempts}}' }),
      node('err', 'action', { actionType: 'message', targetMode: 3, message: 'failed after {{temp.attempts}}: {{temp.lastError}}' }),
    ],
    edges: [{ id: 'a', source: 't', target: 'k' }, { id: 'b', source: 'k', target: 'ok' }, { id: 'c', source: 'k', target: 'err', sourceHandle: 'error' }],
  };
}

function rig(flowData: FlowDefinition, failures: unknown[]) {
  const sent: { command: string; params: any }[] = [];
  const history: any[] = [];
  const send = async (_sid: number, command: string, params?: any) => {
    sent.push({ command, params });
    if (command === 'clientkick' || command === 'clientlist') { const f = failures.shift(); if (f) throw f; }
    // Gone after the first kick, as TeamSpeak then says.
    if (command === 'clientinfo') { if (kicks()) throw ts(512); return [{ client_unique_identifier: 'uid=', client_nickname: 'Joe', client_type: '0' }]; }
    return command === 'whoami' ? [{ client_id: '1', client_channel_id: '1' }] : [];
  };
  const status: string[] = [];
  const logs: string[] = [];
  const open = () => ['running', 'waiting'].includes(status.at(-1)!);
  const row = async ({ data }: any = {}) => { if (data?.status) status.push(data.status); return { id: 1, startedAt: new Date(), ...data }; };
  const prisma = {
    botExecution: {
      create: row, update: row,
      updateMany: async (q: any) => { if (!open()) return { count: 0 }; await row(q); return { count: 1 }; },
      findUnique: async () => ({ flowId: 1, resumeNodeId: null, flow: { serverConfigId: 1 } }),
      findMany: async () => (open() ? [{ id: 1 }] : []),
    },
    moderationCase: { findMany: async () => [] }, moderationAction: { createMany: async ({ data }: any) => { history.push(...data); } },
    flowApproval: { updateMany: async () => ({ count: 0 }) },
    botExecutionLog: { create: async ({ data }: any) => { logs.push(data.message); } }, botVariable: { findFirst: async () => null },
  };
  const info = { id: 1, name: 'retry', serverConfigId: 1, virtualServerId: 1, flowData };
  const runner = new FlowRunner(prisma as any, { getBotClient: () => ({ execute: send, executePost: send }) } as any, { clients: new Set() } as any, () => info);
  const kicks = () => sent.filter((c) => c.command === 'clientkick').length;
  return { runner, history, sent, status, logs, info, kicks };
}
const EVENT = { clid: '3' };

test('a passing error is tried again: success on the 2nd attempt continues on the normal output', async () => {
  const r = rig(kickFlow(3), [ts(-1, 'ECONNREFUSED')]);
  await r.runner.execute(r.info, 't', 'webhook', EVENT);
  assert.equal(r.kicks(), 2);
  assert.deepEqual(r.sent.filter((c) => c.command === 'clientpoke').map((c) => c.params.msg), ['ok 2']);
  assert.equal(r.sent.some((c) => c.command === 'sendtextmessage'), false);
  assert.equal(r.status.at(-1), 'completed');
});

test('attempts used up: the last error takes the error output, temp.attempts says how many', async () => {
  const r = rig(kickFlow(2), [ts(-1, 'ETIMEDOUT'), ts(-1, 'ETIMEDOUT'), ts(-1, 'ETIMEDOUT')]);
  await r.runner.execute(r.info, 't', 'webhook', EVENT);
  assert.equal(r.kicks(), 2);
  assert.match(r.sent.find((c) => c.command === 'sendtextmessage')!.params.msg, /^failed after 2: /);
  assert.equal(r.sent.some((c) => c.command === 'clientpoke'), false);
});

test('no retry for errors that do not pass: rights, not found, flood ban - one attempt, error output at once', async () => {
  for (const e of [ts(2568), ts(512), ts(3329)]) {
    const r = rig(kickFlow(5), [e]);
    const started = Date.now();
    await r.runner.execute(r.info, 't', 'webhook', EVENT);
    assert.equal(r.kicks(), 1, e.message);
    assert.match(r.sent.find((c) => c.command === 'sendtextmessage')!.params.msg, /^failed after 1: /);
    assert.ok(Date.now() - started < 1000, 'did not wait');
  }
  // Positive control: without the setting, a passing error is not retried either and there is no temp.attempts.
  const plain = rig(kickFlow(), [ts(-1, 'ECONNREFUSED')]);
  await plain.runner.execute(plain.info, 't', 'webhook', EVENT);
  assert.equal(plain.kicks(), 1);
  assert.match(plain.sent.find((c) => c.command === 'sendtextmessage')!.params.msg, /^failed after : /);
});

test('a flow switched off during the wait is cancelled and never tries again', async () => {
  const r = rig(kickFlow(3), [ts(-1, 'ECONNREFUSED')]);
  const started = Date.now();
  const run = r.runner.execute(r.info, 't', 'webhook', EVENT);
  await new Promise((res) => setTimeout(res, 200));
  await r.runner.cancelFlow(1);
  await run;
  assert.ok(Date.now() - started < 1000, 'the wait of 2 s was cut short');
  assert.equal(r.kicks(), 1);
  assert.equal(r.status.at(-1), 'cancelled');
  assert.equal(r.sent.some((c) => c.command === 'sendtextmessage' || c.command === 'clientpoke'), false);
});

test('"done already" counts as success from the 2nd attempt on, with a note in the log; on the 1st it is an error', async () => {
  // The answer to the first kick got lost: TeamSpeak then no longer knows the client.
  const lost = rig(kickFlow(3), [ts(-1, 'ECONNRESET'), ts(512)]);
  await lost.runner.execute(lost.info, 't', 'webhook', EVENT);
  assert.equal(lost.kicks(), 2);
  assert.deepEqual(lost.sent.filter((c) => c.command === 'clientpoke').map((c) => c.params.msg), ['ok 2']);
  assert.ok(lost.logs.some((l) => /^Attempt 2: clientkick is done already \(ts 512\)/.test(l)), lost.logs.join('\n'));
  assert.deepEqual(lost.history.map((h) => [h.kind, h.clientUid]), [['kick', 'uid=']], 'the moderation file has the kick, once');
  // Refused for sure the first time, then the client left by itself: nobody was kicked, whatever the 512 says.
  const left = rig(kickFlow(3), [ts(-1, 'ECONNREFUSED'), ts(512)]);
  await left.runner.execute(left.info, 't', 'webhook', EVENT);
  assert.deepEqual([left.status.at(-1), left.history], ['completed', []]);
  // Another answer than "done already" stays the failure it is.
  const other = rig(kickFlow(3), [ts(-1, 'ECONNRESET'), ts(2568)]);
  await other.runner.execute(other.info, 't', 'webhook', EVENT);
  assert.match(other.sent.find((c) => c.command === 'sendtextmessage')!.params.msg, /^failed after 2: ts 2568/);
});

test('which answer means "done already", per command as measured', () => {
  const done: [string, object, number][] = [
    ['servergroupaddclient', {}, 2561], ['servergroupdelclient', {}, 2563], ['clientmove', {}, 770], ['clientkick', { reasonid: 4 }, 770],
    ['clientkick', { reasonid: '5' }, 512], ['channeldelete', {}, 768], ['bandel', {}, 3328], ['ServerGroupAddClient', {}, 2561],
  ];
  for (const [command, params, code] of done) assert.equal(isAlreadyDone(command, params, ts(code)), true, `${command} ${code}`);
  const not: [string, object, unknown][] = [
    ['servergroupaddclient', {}, ts(512)], ['servergroupaddclient', {}, ts(2563)], ['clientkick', { reasonid: 4 }, ts(512)], ['clientkick', { reasonid: 5 }, ts(770)],
    ['channelcreate', {}, ts(771)], ['sendtextmessage', {}, ts(512)], ['clientpoke', {}, ts(512)], ['banclient', {}, ts(512)],
    ['clientmove', {}, new Error('already member of channel')], ['toString', {}, ts(0)],
  ];
  for (const [command, params, err] of not) assert.equal(isAlreadyDone(command, params, err), false, command);
});

test('a test run neither waits nor retries; it notes that a real run would', async () => {
  const flow = kickFlow();
  flow.nodes[1] = node('k', 'action', { actionType: 'webquery', command: 'clientlist', retryAttempts: 3 });
  const r = rig(flow, [ts(-1, 'ECONNREFUSED')]);
  const report = await r.runner.test(r.info, 't', 'webhook', EVENT) as FlowTestReport;
  assert.equal(r.sent.filter((c) => c.command === 'clientlist').length, 1);
  const step = report.steps.find((s) => s.nodeId === 'k')!;
  assert.equal(step.branch, 'error');
  assert.ok(step.effects.some((e) => e.kind === 'note' && e.code === 'retryNotRun'));
});
