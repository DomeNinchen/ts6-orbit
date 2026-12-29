import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { flowToTemplate } from '@ts6/common';
import { FlowRunner } from './flow-runner.js';
import { ExecutionContext } from './context.js';
import { FlowTestTrace } from './flow-test-trace.js';
import { normalizeFlowData } from './normalize-flow.js';
import { isTransientError } from './retry.js';
import { flowLogicKey } from '../utils/flow-approval.js';

// Test responses of HTTP Request / Webhook nodes (#51): they stand in for the answer in test mode only.

/** A runner whose HTTP nodes may reach a local listener (the SSRF rules would refuse 127.0.0.1). */
function harness() {
  const prisma = { botSecret: { findMany: async () => [] }, botExecutionLog: { create: async () => undefined } } as any;
  const runner = new FlowRunner(prisma, {} as any, {} as any) as any;
  runner.ssrf = { validateUrl: async () => ({ valid: true }), axiosOptions: { proxy: false } };
  const ctx = (trace?: FlowTestTrace) => new ExecutionContext(prisma, 1, 1, 1, 1, 'event', {}, undefined, trace);
  return { runner, ctx };
}

function traced() {
  const trace = new FlowTestTrace();
  trace.begin({ id: 'h', type: 'action', data: { label: 'h' } } as any);
  return trace;
}

async function listener() {
  let calls = 0;
  const server = http.createServer((_req, res) => { calls++; res.setHeader('content-type', 'application/json'); res.end('{"real":true}'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { calls: () => calls, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/check`, close: () => new Promise((r) => server.close(r)) };
}

test('a success test response is stored like a real answer, and nothing is sent', async () => {
  const l = await listener();
  try {
    const { runner, ctx } = harness();
    const trace = traced();
    const c = ctx(trace);
    await runner.executeHttpRequest({ url: l.url, method: 'GET', storeAs: 'reply', testResponse: { kind: 'success', status: 201, body: '{"allowed":true,"n":3}' } }, c);
    assert.equal(await c.resolveTemplate('{{temp.reply.allowed}}/{{temp.reply.n}}'), 'true/3');
    const effect = trace.steps[0].effects[0] as any;
    assert.deepEqual(effect.mock, { kind: 'success', status: 201, body: '{"allowed":true,"n":3}' });
    assert.ok(!trace.steps[0].effects.some((e: any) => e.kind === 'note'), 'no "answer unknown" note');
    // A body that is no JSON stays text; a webhook node takes it the same way.
    const c2 = ctx(traced());
    await runner.executeWebhook({ url: l.url, storeAs: 'w', testResponse: { kind: 'success', body: 'plain' } }, c2);
    assert.equal(await c2.resolveTemplate('{{temp.w}}'), 'plain');
    assert.equal(l.calls(), 0, 'a test sent a request');
  } finally { await l.close(); }
});

test('error, timeout and no-connection test responses fail the node the way a real answer would', async () => {
  const { runner, ctx } = harness();
  const fails = async (node: 'executeHttpRequest' | 'executeWebhook', testResponse: unknown) => {
    try { await runner[node]({ url: 'https://api.example.com/x', storeAs: 's', testResponse }, ctx(traced())); } catch (err) { return err as any; }
    assert.fail('the node did not fail');
  };
  const e503 = await fails('executeHttpRequest', { kind: 'httpError', status: 503 });
  assert.match(e503.message, /^Request failed with status code 503 \(test response\)$/);
  assert.equal(isTransientError(e503), true, 'a Retry setting treats 503 as passing, like a real one');
  const e404 = await fails('executeHttpRequest', { kind: 'httpError', status: 404 });
  assert.equal(isTransientError(e404), false);
  assert.match((await fails('executeHttpRequest', { kind: 'timeout' })).message, /timeout of 15000ms exceeded/);
  const webhookTimeout = await fails('executeWebhook', { kind: 'timeout' });
  assert.match(webhookTimeout.message, /timeout of 10000ms exceeded/);
  assert.equal(isTransientError(webhookTimeout), true);
  const refused = await fails('executeWebhook', { kind: 'networkError' });
  assert.equal(refused.code, 'ECONNREFUSED');
  // An out-of-range status falls back to a valid one instead of being trusted.
  assert.match((await fails('executeHttpRequest', { kind: 'httpError', status: 200 })).message, /status code 500/);
});

test('without a test response the answer stays unknown, as before', async () => {
  const { runner, ctx } = harness();
  const trace = traced();
  const c = ctx(trace);
  await runner.executeHttpRequest({ url: 'https://api.example.com/x', storeAs: 'reply', testResponse: { kind: 'bogus' } }, c);
  assert.equal(await c.resolveTemplate('{{temp.reply}}'), '');
  assert.ok(trace.steps[0].effects.some((e: any) => e.kind === 'note' && e.code === 'responseUnknown'));
  assert.equal((trace.steps[0].effects[0] as any).mock, undefined);
});

test('positive control: a real run ignores the test response and really calls the address', async () => {
  const l = await listener();
  try {
    const { runner, ctx } = harness();
    for (const node of ['executeHttpRequest', 'executeWebhook'] as const) {
      const c = ctx();
      await runner[node]({ url: l.url, method: 'POST', storeAs: 'reply', testResponse: { kind: 'httpError', status: 500 } }, c);
      assert.equal(await c.resolveTemplate('{{temp.reply.real}}'), 'true', `${node} stored the real answer`);
    }
    assert.equal(l.calls(), 2);
  } finally { await l.close(); }
});

test('the test response reaches the engine, needs no new approval and stays out of a template export', () => {
  const node = (testResponse?: unknown, url = 'https://api.example.com/x') =>
    ({ id: 'h', type: 'action_httpRequest', label: 'Check', config: { url, method: 'GET', storeAs: 'r' }, x: 0, y: 0, ...(testResponse ? { testResponse } : {}) });
  const withMock = { nodes: [node({ kind: 'success', status: 200, body: 'MOCK-BODY-7731' })], edges: [] };
  assert.deepEqual((normalizeFlowData(withMock).nodes[0].data as any).testResponse, { kind: 'success', status: 200, body: 'MOCK-BODY-7731' });
  assert.equal(flowLogicKey(withMock), flowLogicKey({ nodes: [node()], edges: [] }), 'a changed test response changes what the flow does');
  assert.notEqual(flowLogicKey(withMock), flowLogicKey({ nodes: [node(undefined, 'https://other.example')], edges: [] }), 'control: a changed address does count');
  assert.ok(JSON.stringify(withMock).includes('MOCK-BODY-7731'), 'control: the flow carries it');
  assert.ok(!JSON.stringify(flowToTemplate(withMock, { name: 'X' })).includes('MOCK-BODY-7731'), 'the export carries the test response');
  assert.ok(!JSON.stringify(flowToTemplate(withMock, { name: 'X' })).includes('testResponse'));
});
