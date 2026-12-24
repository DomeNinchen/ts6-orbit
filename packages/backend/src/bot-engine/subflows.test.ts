// Subflows (#41): a Call Subflow node runs a subflow inside the caller's execution and goes on at the exit it reached.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FlowRunner } from './flow-runner.js';
import { normalizeFlowData } from './normalize-flow.js';
import { flowLogicKey } from '../utils/flow-approval.js';
import { assertSubflowCalls, callersOf, reachableSubflows, type CallGraphFlow } from '../utils/subflows.js';

// Flows in the editor format, the way the editor stores them.
const n = (id: string, type: string, config: any = {}) => ({ id, type, label: id, config, x: 0, y: 0 });
const e = (source: string, target: string, sourcePort = 'out') => ({ id: `${source}-${target}-${sourcePort}`, source, sourcePort, target, targetPort: 'in' });

/** "Check group": allowed when event.groups lists group 6, with the reason as a return value. */
const checkGroup = {
  nodes: [
    n('start', 'subflow_start', { params: [{ name: 'clid', type: 'number' }, { name: 'groups', type: 'text' }] }),
    n('cond', 'condition', { expression: "hasGroup(event.groups, '6')" }),
    n('allow', 'subflow_exit', { name: 'Allowed', values: [{ name: 'reason', value: 'group 6 of {{event.clid}}' }] }),
    n('deny', 'subflow_exit', { name: 'Denied', values: [] }),
  ],
  edges: [e('start', 'cond'), e('cond', 'allow', 'true'), e('cond', 'deny', 'false')],
};

/** trigger -> Call -> one Log per exit and one on error. */
function caller(call: any, exits = ['allow', 'deny'], withError = true) {
  return {
    nodes: [
      n('t', 'trigger_webhook', { path: 'x' }),
      n('call', 'subflow_call', { subflowId: 10, params: { clid: '{{event.clid}}', groups: '{{event.groups}}' }, ...call }),
      ...exits.map((x) => n(`log_${x}`, 'log', { message: `${x} {{temp.subflow.exit}} {{temp.subflow.reason}}` })),
      n('log_error', 'log', { message: 'error {{temp.lastError}}' }),
    ],
    edges: [e('t', 'call'), ...exits.map((x) => e('call', `log_${x}`, x)), ...(withError ? [e('call', 'log_error', 'error')] : [])],
  };
}

/** A runner over an in-memory database holding `subflows` (id -> row fields). */
function rig(subflows: Record<number, any>) {
  const executions: any[] = [];
  const logs: any[] = [];
  const posts: any[] = [];
  const prisma = {
    botExecution: {
      create: async ({ data }: any) => { executions.push({ id: executions.length + 1, startedAt: new Date(), ...data }); return executions.at(-1); },
      update: async ({ where, data }: any) => Object.assign(executions.find((x) => x.id === where.id), data),
      updateMany: async () => ({ count: 0 }),
    },
    botExecutionLog: { create: async ({ data }: any) => { logs.push(data); } },
    botVariable: { findMany: async () => [], findFirst: async () => null },
    botFlow: {
      findUnique: async ({ where }: any) => {
        const s = subflows[where.id];
        return s ? { id: where.id, name: `Sub ${where.id}`, kind: 'subflow', serverConfigId: 1, virtualServerId: 1, version: 2, approvedAt: null, ...s, flowData: JSON.stringify(s.flowData) } : null;
      },
    },
  };
  const client = { execute: async () => [], executePost: async (_sid: number, cmd: string, p: any) => { posts.push({ cmd, ...p }); return []; } };
  const runner = new FlowRunner(prisma as any, { getBotClient: () => client } as any, { clients: new Set() } as any, () => ({} as any));
  const run = async (flowData: any, event: Record<string, string> = { clid: '7', groups: '6,8' }) => {
    await runner.execute({ id: 1, name: 'caller', serverConfigId: 1, virtualServerId: 1, flowData: normalizeFlowData(flowData) }, 't', 'webhook', event);
    return { execution: executions.at(-1), messages: logs.filter((l) => l.executionId === executions.at(-1).id && l.level !== 'debug' && l.nodeName?.startsWith('log_')).map((l) => l.message) };
  };
  /** A flow test (FlowRunner.test) of `flowData` from node `from`; nothing is written. */
  const trial = (flowData: any, event: Record<string, string>, from = 't', force: Record<string, boolean | string> = {}) =>
    runner.test({ id: 1, name: 'caller', serverConfigId: 1, virtualServerId: 1, flowData: normalizeFlowData(flowData) }, from, from === 't' ? 'webhook' : 'subflow', event, undefined, new Map(Object.entries(force)));
  return { run, trial, logs, posts, executions };
}

test('parameters go in as event.*, the exit reached picks the output, its values come back in temp', async () => {
  const { run } = rig({ 10: { flowData: checkGroup } });
  assert.deepEqual((await run(caller({}))).messages, ['allow Allowed group 6 of 7']);
  assert.deepEqual((await run(caller({}), { clid: '7', groups: '8,16' })).messages, ['deny Denied ']);
});

test('the subflow\'s log lines belong to the caller\'s execution, under the subflow\'s id', async () => {
  const { run, logs } = rig({ 10: { flowData: checkGroup } });
  const { execution } = await run(caller({}));
  assert.equal(execution.status, 'completed');
  const inSub = logs.filter((l) => l.flowId === 10);
  assert.ok(inSub.length > 0 && inSub.every((l) => l.executionId === execution.id));
  assert.ok(logs.some((l) => l.message === "Calling subflow 'Sub 10' (version 2)"));
});

test('a parameter that does not fit its type takes the error output; without one the execution fails', async () => {
  const { run } = rig({ 10: { flowData: checkGroup } });
  const wired = await run(caller({}), { clid: 'abc', groups: '6' });
  assert.equal(wired.messages.length, 1);
  assert.match(wired.messages[0], /^error Subflow 'Sub 10', parameter 'clid'/);
  const bare = await run(caller({}, ['allow', 'deny'], false), { clid: 'abc', groups: '6' });
  assert.equal(bare.execution.status, 'failed');
  assert.match(bare.execution.error, /parameter 'clid'/);
});

test('the time limit ends a slow subflow on the error output, without waiting out its Delay', async () => {
  const slow = {
    nodes: [n('start', 'subflow_start'), n('wait', 'delay', { delay: 5000 }), n('done', 'subflow_exit', { name: 'Done' })],
    edges: [e('start', 'wait'), e('wait', 'done')],
  };
  const { run } = rig({ 10: { flowData: slow } });
  const t0 = Date.now();
  const { messages } = await run(caller({ timeoutSeconds: 1 }, ['done']));
  assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms`);
  assert.deepEqual(messages, ["error Subflow 'Sub 10': Time limit of the subflow call reached"]);
});

test('the time limit counts as reached in its very millisecond, where a Delay cut to it ends when its timer fires 1 ms early', async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', ((done: () => void, ms: number) => { now += ms - 1; setImmediate(done); }) as any);
  const slow = {
    nodes: [n('start', 'subflow_start'), n('wait', 'delay', { delay: 5000 }), n('done', 'subflow_exit', { name: 'Done' })],
    edges: [e('start', 'wait'), e('wait', 'done')],
  };
  const { run } = rig({ 10: { flowData: slow } });
  assert.deepEqual((await run(caller({ timeoutSeconds: 1 }, ['done']))).messages, ["error Subflow 'Sub 10': Time limit of the subflow call reached"]);
  assert.equal(now, 1_001_000);

  // The limit holds for a nested call too: its error output leads to no further node of the outer subflow.
  const outer = {
    nodes: [n('start', 'subflow_start'), n('call', 'subflow_call', { subflowId: 11 }), n('done', 'subflow_exit', { name: 'Done' })],
    edges: [e('start', 'call'), e('call', 'done', 'error')],
  };
  const nested = rig({ 10: { flowData: outer }, 11: { flowData: slow } });
  assert.deepEqual((await nested.run(caller({ timeoutSeconds: 1 }, ['done']))).messages, ["error Subflow 'Sub 10': Time limit of the subflow call reached"]);
  assert.equal(now, 1_002_000);
});

test('subflows nest at most SUBFLOW_MAX_DEPTH (5) deep', async () => {
  // 10 -> 11 -> 12 -> 13 -> 14 is depth 5 and fine; 15 would be the sixth.
  const chainTo = (next: number | null) => (next === null
    ? { nodes: [n('start', 'subflow_start'), n('done', 'subflow_exit', { name: 'Done' })], edges: [e('start', 'done')] }
    : {
      nodes: [n('start', 'subflow_start'), n('call', 'subflow_call', { subflowId: next }), n('done', 'subflow_exit', { name: 'Done' })],
      edges: [e('start', 'call'), e('call', 'done', 'done')],
    });
  const five = rig({ 10: { flowData: chainTo(11) }, 11: { flowData: chainTo(12) }, 12: { flowData: chainTo(13) }, 13: { flowData: chainTo(14) }, 14: { flowData: chainTo(null) } });
  assert.deepEqual((await five.run(caller({}, ['done']))).messages, ['done Done ']);
  const six = rig({ 10: { flowData: chainTo(11) }, 11: { flowData: chainTo(12) }, 12: { flowData: chainTo(13) }, 13: { flowData: chainTo(14) }, 14: { flowData: chainTo(15) }, 15: { flowData: chainTo(null) } });
  const { messages } = await six.run(caller({}, ['done']));
  assert.equal(messages.length, 1);
  assert.match(messages[0], /nested more than 5 deep/);
});

test('a subflow that calls itself stops at the depth limit instead of running away', async () => {
  const self = { nodes: [n('start', 'subflow_start'), n('call', 'subflow_call', { subflowId: 10 })], edges: [e('start', 'call')] };
  const { run } = rig({ 10: { flowData: self } });
  const { execution } = await run(caller({}, [], false));
  assert.equal(execution.status, 'failed');
  assert.match(execution.error, /nested more than 5 deep/);
});

test('missing, foreign, normal, unapproved imported and exit-less subflows all end on the error output', async () => {
  const noExit = { nodes: [n('start', 'subflow_start'), n('l', 'log', { message: 'x' })], edges: [e('start', 'l')] };
  const cases: [Record<number, any>, RegExp][] = [
    [{}, /Subflow 10 does not exist/],
    [{ 10: { flowData: checkGroup, kind: 'flow' } }, /Subflow 10 does not exist/],
    [{ 10: { flowData: checkGroup, virtualServerId: 2 } }, /belongs to another virtual server/],
    [{ 10: { flowData: { ...checkGroup, imported: { id: 'x', version: '1.0.0' } } } }, /not approved by an admin/],
    [{ 10: { flowData: noExit } }, /ended without reaching an exit/],
  ];
  for (const [subflows, error] of cases) {
    const { messages } = await rig(subflows).run(caller({}));
    assert.equal(messages.length, 1);
    assert.match(messages[0], error);
  }
});

test('actions inside a subflow act on its parameters: a kick there kicks event.clid as passed in', async () => {
  const kicker = {
    nodes: [n('start', 'subflow_start', { params: [{ name: 'clid', type: 'text' }] }), n('kick', 'action_kick', { reason: 'bye' }), n('done', 'subflow_exit', { name: 'Done' })],
    edges: [e('start', 'kick'), e('kick', 'done')],
  };
  const { run, posts } = rig({ 10: { flowData: kicker } });
  await run(caller({ params: { clid: '42' } }, ['done']), { clid: '7' });
  assert.deepEqual(posts.map((p) => [p.cmd, p.clid]), [['clientkick', '42']]);
});

test('positive control: a flow without subflows still runs as before', async () => {
  const { run } = rig({});
  const plain = { nodes: [n('t', 'trigger_webhook', { path: 'x' }), n('log_x', 'log', { message: 'plain' })], edges: [e('t', 'log_x')] };
  const { execution, messages } = await run(plain);
  assert.equal(execution.status, 'completed');
  assert.deepEqual(messages, ['plain']);
});

// --- The checks on save (utils/subflows.ts) ---

const flow = (id: number, kind: string, calls: number[], extra: Partial<CallGraphFlow> = {}): CallGraphFlow =>
  ({ id, name: `F${id}`, description: null, kind, enabled: false, approvedAt: null, flowData: {}, calls, ...extra });
const graphOf = (...flows: CallGraphFlow[]) => new Map(flows.map((f) => [f.id, f]));
const calling = (...ids: number[]) => ({ nodes: ids.map((id, i) => n(`c${i}`, 'subflow_call', { subflowId: id })), edges: [] });

test('saving rejects a cycle through other subflows and a call to anything but a subflow of this virtual server', () => {
  // 1 -> 2 -> 3; saving 3 with a call to 1 closes the circle.
  const graph = graphOf(flow(1, 'subflow', [2]), flow(2, 'subflow', [3]), flow(3, 'subflow', []), flow(4, 'flow', []));
  assert.throws(() => assertSubflowCalls(graph, 3, calling(1)), /circle/);
  assert.throws(() => assertSubflowCalls(graph, 3, calling(3)), /circle/);
  assert.throws(() => assertSubflowCalls(graph, 3, calling(4)), /not a subflow/);
  assert.throws(() => assertSubflowCalls(graph, null, calling(99)), /not a subflow/);
  // Positive control: a call down the chain, and a new flow calling the top.
  assert.doesNotThrow(() => assertSubflowCalls(graph, 1, calling(3)));
  assert.doesNotThrow(() => assertSubflowCalls(graph, null, calling(1)));
});

test('a subflow\'s callers include the ones that reach it through another subflow', () => {
  const graph = graphOf(flow(1, 'flow', [2]), flow(2, 'subflow', [3]), flow(3, 'subflow', []), flow(4, 'flow', []));
  assert.deepEqual(callersOf(graph, 3).map((f) => f.id), [1, 2]);
  assert.deepEqual(reachableSubflows(graph, [2]).map((f) => f.id), [2, 3]);
});

test('a change to a subflow\'s parameters, exits or call counts as a change of what it does (approval)', () => {
  const key = (f: any) => flowLogicKey(f);
  const changed = (edit: (f: any) => void) => { const f = structuredClone(checkGroup); edit(f); return key(f) !== key(checkGroup); };
  assert.ok(changed((f) => { f.nodes[0].config.params[1].type = 'number'; }));
  assert.ok(changed((f) => { f.nodes[2].config.values[0].value = 'other'; }));
  assert.ok(changed((f) => { f.nodes[3].config.name = 'Nope'; }));
  const call = caller({});
  assert.notEqual(key(call), key(caller({ subflowId: 11 })));
  // Positive control: moving a node is no change.
  assert.ok(!changed((f) => { f.nodes[1].x = 500; }));
});

// --- Stage 2: tests across calls ---

test('a test marks the subflow\'s steps with its name and depth; forcing a branch only reaches the tested flow', async () => {
  const { trial } = rig({ 10: { flowData: checkGroup } });
  // The caller has a condition with the same id as the subflow's ("cond"): forcing it must leave the subflow alone.
  const flow = caller({});
  flow.nodes.splice(1, 0, n('cond', 'condition', { expression: '1 == 1' }));
  flow.edges = [e('t', 'cond'), e('cond', 'call', 'true'), ...flow.edges.filter((x) => x.source !== 't')];
  const report = await trial(flow, { clid: '7', groups: '8' }, 't', { cond: true });
  const inSub = report.steps.filter((s) => s.subflow);
  assert.deepEqual(inSub.map((s) => [s.nodeId, s.subflow, s.depth]), [['start', 'Sub 10', 1], ['cond', 'Sub 10', 1], ['deny', 'Sub 10', 1]]);
  assert.ok(report.steps.filter((s) => !s.subflow).every((s) => s.depth === undefined));
  assert.equal(inSub[1].forced, undefined, 'the subflow\'s own condition was evaluated, not forced');
  assert.equal(report.steps.find((s) => !s.subflow && s.nodeId === 'cond')?.forced, true);
});

test('a test keeps the subflow\'s variables apart from the caller\'s, even with the same name', async () => {
  const counting = (who: string) => n(`v_${who}`, 'variable', { operation: 'set', name: 'count', value: who });
  const sub = {
    nodes: [n('start', 'subflow_start', { params: [] }), counting('sub'), n('done', 'subflow_exit', { name: 'Done', values: [] })],
    edges: [e('start', 'v_sub'), e('v_sub', 'done')],
  };
  const flow = {
    nodes: [n('t', 'trigger_webhook', { path: 'x' }), counting('caller'), n('call', 'subflow_call', { subflowId: 10, params: {} }), n('read', 'log', { message: 'caller sees {{var.count}}' })],
    edges: [e('t', 'v_caller'), e('v_caller', 'call'), e('call', 'read', 'done')],
  };
  const report = await rig({ 10: { flowData: sub } }).trial(flow, {});
  assert.deepEqual(report.variables.map((v) => [v.name, v.after]).sort(), [['Sub 10 › count', 'sub'], ['count', 'caller']]);
  assert.ok(report.steps.some((s) => s.logs.some((l) => l.message === 'caller sees caller')));
});

test('a subflow tested on its own starts at its Start node and says which exit it ended at', async () => {
  const { trial } = rig({});
  const report = await trial(checkGroup, { clid: '7', groups: '6' }, 'start');
  assert.equal(report.status, 'completed');
  const last = report.steps.at(-1)!;
  assert.equal(last.nodeId, 'allow');
  assert.ok(last.logs.some((l) => l.message === `Ends at exit 'Allowed' with {"reason":"group 6 of 7"}`), JSON.stringify(last.logs));
});

test('a test may run an imported subflow an admin has not approved yet; a real run may not', async () => {
  const { trial, run } = rig({ 10: { flowData: { ...checkGroup, imported: { id: 'x', version: '1.0.0', name: 'x', subflow: 'sf1' } } } });
  const report = await trial(caller({}), { clid: '7', groups: '6' });
  assert.ok(report.steps.some((s) => s.nodeId === 'log_allow'), 'the test went through the subflow');
  assert.match((await run(caller({}))).messages[0], /^error Subflow 'Sub 10' is imported and not approved/);
});

test('a test goes through two nested subflows and on at the caller', async () => {
  const exit = (id: string, value: string) => n(id, 'subflow_exit', { name: 'Done', values: [{ name: 'greeting', value }] });
  const inner = { nodes: [n('s', 'subflow_start', { params: [{ name: 'name', type: 'text' }] }), exit('x', 'Hi {{event.name}}')], edges: [e('s', 'x')] };
  const outer = {
    nodes: [n('s', 'subflow_start', { params: [{ name: 'name', type: 'text' }] }), n('c', 'subflow_call', { subflowId: 11, params: { name: '{{event.name}}' }, storeAs: 'in' }), exit('x', '{{temp.in.greeting}}!')],
    edges: [e('s', 'c'), e('c', 'x', 'x')],
  };
  const flow = {
    nodes: [n('t', 'trigger_webhook', { path: 'x' }), n('c', 'subflow_call', { subflowId: 10, params: { name: 'Dome' }, storeAs: 'out' }), n('log_x', 'log', { message: 'got {{temp.out.greeting}}' })],
    edges: [e('t', 'c'), e('c', 'log_x', 'x')],
  };
  const { trial, run } = rig({ 10: { flowData: outer }, 11: { flowData: inner } });
  assert.deepEqual((await run(flow)).messages, ['got Hi Dome!'], 'positive control: a real run');
  const report = await trial(flow, {});
  assert.equal(report.status, 'completed', JSON.stringify(report.steps.map((s) => [s.nodeId, s.subflow, s.error, s.logs])));
  assert.ok(report.steps.some((s) => s.nodeId === 'log_x' && s.logs.some((l) => l.message === 'got Hi Dome!')));
});
