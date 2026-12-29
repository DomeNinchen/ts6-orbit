import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FlowDefinition, FlowNode, FlowTestReport } from '@ts6/common';
import { Debouncer, DEBOUNCE_MAX_KEYS } from './debouncer.js';
import { FlowRunner } from './flow-runner.js';
import { normalizeFlowData } from './normalize-flow.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('Debouncer: a burst ends the earlier waits at once; the last goes on with the count; other keys are separate', async () => {
  const d = new Debouncer();
  const a = d.wait('k', 200);
  await sleep(20);
  const b = d.wait('k', 200);
  const other = d.wait('j', 200);
  // Ends before the event loop goes on, so without waiting for any timer
  const atOnce = await Promise.race([a, new Promise((r) => setImmediate(r, 'still waiting'))]);
  assert.deepEqual(atOnce, { outcome: 'merged', count: 1 });
  await sleep(20);
  const c = d.wait('k', 200);
  assert.deepEqual(await b, { outcome: 'merged', count: 2 });
  assert.deepEqual(await c, { outcome: 'last', count: 3 });
  assert.deepEqual(await other, { outcome: 'last', count: 1 });
  assert.equal(d.size, 0);
  // After the quiet time a new burst counts from 1 again.
  assert.deepEqual(await d.wait('k', 10), { outcome: 'last', count: 1 });
});

test('Debouncer: beyond the key cap a new key goes on at once; a key already waiting still merges', async () => {
  const d = new Debouncer();
  const waits = Array.from({ length: DEBOUNCE_MAX_KEYS }, (_, i) => d.wait(`k${i}`, 50));
  assert.deepEqual(await d.wait('new', 50), { outcome: 'full', count: 1 });
  const again = d.wait('k0', 50);
  assert.deepEqual(await waits[0], { outcome: 'merged', count: 1 });
  assert.deepEqual(await again, { outcome: 'last', count: 2 });
  await Promise.all(waits);
});

test('Debouncer: an abort ends the wait at once and forgets the key; one aborted before does not touch a waiting run', async () => {
  const d = new Debouncer();
  const abort = new AbortController();
  const started = Date.now();
  const a = d.wait('k', 5000, abort.signal);
  const b = d.wait('j', 100);
  abort.abort();
  await a;
  assert.ok(Date.now() - started < 90);
  assert.equal(d.size, 1);
  await d.wait('j', 5000, abort.signal);
  assert.deepEqual(await b, { outcome: 'last', count: 1 });
  // A key whose run was cancelled starts counting afresh.
  assert.deepEqual(await d.wait('k', 10), { outcome: 'last', count: 1 });
});

test('normalizer: key as text, quiet time 1..300 s, default 10', () => {
  const data = (config: object) => normalizeFlowData({ nodes: [{ id: 'd', type: 'debounce', config }], edges: [] }).nodes[0].data as any;
  assert.deepEqual(data({}), { nodeType: 'debounce', label: 'debounce', key: '', waitSeconds: 10 });
  assert.equal(data({ waitSeconds: '30', key: '{{event.clid}}' }).waitSeconds, 30);
  assert.equal(data({ waitSeconds: 9999 }).waitSeconds, 300);
  assert.equal(data({ waitSeconds: -5 }).waitSeconds, 1);
});

// --- In a run: trigger -> debounce (key per event.who, 1 s) -> poke with the event's clid and the count ---

const node = (id: string, type: string, data: object): FlowNode => ({ id, type, position: { x: 0, y: 0 }, data: { label: id, ...data } } as any);
const FLOW: FlowDefinition = {
  nodes: [
    node('t', 'trigger', { triggerType: 'webhook', webhookPath: 'x', method: 'POST' }),
    node('d', 'debounce', { key: '{{event.who}}', waitSeconds: 1 }),
    node('p', 'action', { actionType: 'poke', message: 'clid {{event.clid}} of {{temp.debounceCount}}' }),
  ],
  edges: [{ id: 'a', source: 't', target: 'd' }, { id: 'b', source: 'd', target: 'p' }],
};

function rig() {
  const sent: { command: string; params: any }[] = [];
  const send = async (_sid: number, command: string, params?: any) => {
    sent.push({ command, params });
    return command === 'whoami' ? [{ client_id: '1', client_channel_id: '1' }] : [];
  };
  let nextId = 1;
  const rows = new Map<number, { status: string; error?: string }>();
  const prisma = {
    botExecution: {
      create: async () => { const id = nextId++; rows.set(id, { status: 'running' }); return { id, startedAt: new Date() }; },
      updateMany: async ({ where, data }: any) => {
        const r = rows.get(where.id);
        if (!r || !['running', 'waiting'].includes(r.status)) return { count: 0 };
        Object.assign(r, data);
        return { count: 1 };
      },
      findUnique: async () => ({ flowId: 1, resumeNodeId: null, flow: { serverConfigId: 1 } }),
      findMany: async () => [...rows].filter(([, r]) => r.status === 'running').map(([id]) => ({ id })),
    },
    flowApproval: { updateMany: async () => ({ count: 0 }) },
    botExecutionLog: { create: async () => ({}) },
    botVariable: { findFirst: async () => null },
  };
  const info = { id: 1, name: 'debounce', serverConfigId: 1, virtualServerId: 1, flowData: FLOW };
  const runner = new FlowRunner(prisma as any, { getBotClient: () => ({ execute: send, executePost: send }) } as any, { clients: new Set() } as any, () => info);
  const pokes = () => sent.filter((c) => c.command === 'clientpoke').map((c) => c.params.msg);
  return { runner, info, rows, pokes };
}

test('a burst of runs with the same key: the earlier ones end merged at once, the last goes on with its own event data', async () => {
  const r = rig();
  const started = Date.now();
  const runs = [r.runner.execute(r.info, 't', 'webhook', { who: 'a', clid: '11' })];
  await sleep(100);
  runs.push(r.runner.execute(r.info, 't', 'webhook', { who: 'a', clid: '12' }));
  await sleep(100);
  runs.push(r.runner.execute(r.info, 't', 'webhook', { who: 'a', clid: '13' }));
  // Positive control: another key is not merged with them.
  runs.push(r.runner.execute(r.info, 't', 'webhook', { who: 'b', clid: '21' }));
  await Promise.all(runs.slice(0, 2));
  assert.ok(Date.now() - started < 600, 'the merged runs ended at once');
  await Promise.all(runs);
  assert.deepEqual(r.pokes().sort(), ['clid 13 of 3', 'clid 21 of 1']);
  assert.deepEqual([...r.rows.values()].map((x) => x.status), ['completed', 'completed', 'completed', 'completed']);
  assert.match(r.rows.get(1)!.error!, /^Merged/);
  assert.match(r.rows.get(2)!.error!, /^Merged/);
  assert.equal(r.rows.get(3)!.error, undefined);
  assert.ok(Date.now() - started >= 1200, 'the last one waited its full quiet time after the last arrival');
});

test('a flow switched off during the wait is cancelled and does nothing', async () => {
  const r = rig();
  const started = Date.now();
  const run = r.runner.execute(r.info, 't', 'webhook', { who: 'a', clid: '11' });
  await sleep(100);
  await r.runner.cancelFlow(1);
  await run;
  assert.ok(Date.now() - started < 600, 'the wait of 1 s was cut short');
  assert.deepEqual(r.pokes(), []);
  assert.equal(r.rows.get(1)!.status, 'cancelled', r.rows.get(1)!.error);
});

test('a test run does not wait: it notes so and goes on with temp.debounceCount = 1', async () => {
  const r = rig();
  const started = Date.now();
  const report = await r.runner.test(r.info, 't', 'webhook', { who: 'a', clid: '11' }) as FlowTestReport;
  assert.ok(Date.now() - started < 500);
  const step = report.steps.find((s) => s.nodeId === 'd')!;
  assert.ok(step.effects.some((e) => e.kind === 'note' && e.code === 'debounceNotWaited'));
  assert.equal(report.status, 'completed');
  assert.equal(String(report.temp.find((x) => x.name === 'debounceCount')?.value), '1');
});
