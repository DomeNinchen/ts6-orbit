// What a crash does to bot flows: the real backend is killed (SIGKILL) while executions are in the middle of things
// and started again on the same database. A real TeamSpeak user counts what TeamSpeak was really told to do.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { message, onWebhook, relay, sleep, startBackend, until } from './backend.js';
import { connectUser, raiseFloodLimits, testServer, ts } from './live-server.js';

type Backend = Awaited<ReturnType<typeof startBackend>>;
let backend: Backend;
let user: Awaited<ReturnType<typeof connectUser>>;
const lines: Awaited<ReturnType<typeof relay>>[] = [];
const flows = {} as Record<'retry' | 'nextOnTheWay' | 'noAnswer' | 'delay' | 'approval' | 'fence' | 'burst', number>;

const execution = (flow: number) => backend.rows('SELECT * FROM BotExecution WHERE flowId = ?', flow)[0];
const log = (flow: number): string[] => backend.rows('SELECT message FROM BotExecutionLog WHERE flowId = ? ORDER BY id', flow).map((l) => l.message);
const received = (text: string) => user.messages.filter((m) => m === text).length;
const triggered = async (path: string) => assert.deepEqual(await backend.call(path), { status: 200, body: { triggered: 1, dropped: 0 } });
/** TeamSpeak hands messages out in order: once this one is there, every message sent before it is too. */
async function fence(text: string) {
  assert.equal((await backend.call('fence', { text })).status, 200);
  await until(() => received(JSON.stringify({ text })), Boolean, `the message ${text}`);
}

before(async () => {
  await raiseFloodLimits();
  user = await connectUser('Restart user');
  backend = await startBackend();
  const { webqueryPort } = testServer(1);
  for (let i = 0; i < 3; i++) lines.push(await relay(webqueryPort));
  const direct = await backend.addServer('direct', webqueryPort);
  const [broken, holding, answerless] = [await backend.addServer('broken line', lines[0].port), await backend.addServer('holding line', lines[1].port), await backend.addServer('answerless line', lines[2].port)];
  const to = (text: string, config?: object) => message(user.clid, text, config);
  flows.retry = await backend.addFlow('Retry', broken, [onWebhook('retry'), to('retried', { retryAttempts: 5 })]);
  flows.nextOnTheWay = await backend.addFlow('Next on the way', holding, [onWebhook('next'), to('confirmed'), to('held')]);
  flows.noAnswer = await backend.addFlow('No answer', answerless, [onWebhook('answer'), to('unanswered'), to('after-unanswered')]);
  flows.delay = await backend.addFlow('Delay', direct, [onWebhook('delay'), to('before-delay'), { type: 'delay', label: 'Wait', config: { delay: 4000 } }, to('after-delay')]);
  flows.approval = await backend.addFlow('Approval', direct, [onWebhook('approval'), to('before-approval'), { type: 'approval', label: 'Ask', config: { text: 'Go on?' } }, to('after-approval')]);
  flows.fence = await backend.addFlow('Fence', direct, [onWebhook('fence'), to('{{event.webhook_body}}')]);
  flows.burst = await backend.addFlow('Burst', direct, [onWebhook('burst'), to('{{event.webhook_body}}'), to('second {{event.webhook_body}}')]);

  // Everything is brought to its point first, then one kill hits all of it.
  await lines[0].down();
  lines[1].fault.hold = 'held';
  lines[2].fault.loseAnswer = 'unanswered';
  for (const path of ['retry', 'next', 'answer', 'delay', 'approval']) await triggered(path);
  await until(() => log(flows.retry), (l) => l.some((m) => m.includes('trying again in 4 s')), 'the second wait of the Retry');
  await until(() => lines[1].seen.held && lines[2].seen.answerLost, Boolean, 'the two requests on the relays');
  await until(() => execution(flows.delay).status, (s) => s === 'waiting', 'the Delay');
  await until(() => execution(flows.approval).status, (s) => s === 'awaiting_approval', 'the Approval');
  await backend.stop('SIGKILL');
  await lines[0].up();
  lines[1].fault.hold = lines[2].fault.loseAnswer = undefined;
  await backend.start();
});
after(async () => {
  await backend?.close();
  for (const l of lines) await l.down().catch(() => {});
  await user?.close();
  ts.destroy();
});

test('killed while a Retry waits: the execution ends as interrupted and the action is not sent later', async () => {
  const { status, error, endedAt } = execution(flows.retry);
  assert.deepEqual([status, error], ['interrupted', "Interrupted by a backend restart (last node started: 'retried')"]);
  assert.ok(endedAt);
  await fence('after-retry');
  assert.equal(received('retried'), 0);
});

test('killed after a confirmed action: the log says that it is done, and neither it nor the next one is sent again', async () => {
  const { status, error } = execution(flows.nextOnTheWay);
  assert.deepEqual([status, error], ['interrupted', "Interrupted by a backend restart (last node started: 'held')"]);
  assert.equal(log(flows.nextOnTheWay).filter((m) => m === 'Action done: message').length, 1);
  await fence('after-next');
  assert.deepEqual([received('confirmed'), received('held')], [1, 0]);
});

test('killed before the answer of TeamSpeak is there: the action is not logged as done and not sent again', async () => {
  const { status, error } = execution(flows.noAnswer);
  assert.deepEqual([status, error], ['interrupted', "Interrupted by a backend restart (last node started: 'unanswered')"]);
  assert.ok(!log(flows.noAnswer).includes('Action done: message'));
  await fence('after-no-answer');
  assert.deepEqual([received('unanswered'), received('after-unanswered')], [1, 0]);
});

test('killed while a Delay waits: the execution goes on after the restart, every action once', async () => {
  await until(() => execution(flows.delay).status, (s) => s === 'completed', 'the end of the execution');
  await fence('after-the-delay');
  assert.deepEqual([received('before-delay'), received('after-delay')], [1, 1]);
});

test('killed while an approval is open: it can still be decided, and the execution goes on once', async () => {
  assert.equal(execution(flows.approval).status, 'awaiting_approval');
  const { pending } = await backend.api('GET', '/bots/approvals');
  assert.deepEqual(pending.map((p: any) => p.flowName), ['Approval']);
  await backend.api('POST', `/bots/approvals/${pending[0].id}/decide`, { decision: 'approve' });
  await until(() => execution(flows.approval).status, (s) => s === 'completed', 'the end of the execution');
  await fence('after-the-approval');
  assert.deepEqual([received('before-approval'), received('after-approval')], [1, 1]);
});

for (const signal of ['SIGKILL', 'SIGTERM'] as const) {
  test(`${signal} in the middle of a burst of webhook calls: what was answered is on record, no command is sent twice`, async (t) => {
    const from = backend.rows('SELECT coalesce(max(id), 0) AS id FROM BotExecution')[0].id;
    const answers: { sent: string; status: number }[] = [];
    const count = (status: number) => answers.filter((a) => a.status === status).length;
    let next = 0;
    let stopping: Promise<void> | undefined;
    // 30 callers go on until nobody is listening any more; one that is refused waits a moment.
    await Promise.all(Array.from({ length: 30 }, async () => {
      for (let status = 1; status; ) {
        const body = { n: `${signal}-${next++}` };
        ({ status } = await backend.call('burst', body));
        answers.push({ sent: JSON.stringify(body), status });
        if (status === 200 && count(200) === 200) stopping = backend.stop(signal);
        if (status !== 200) await sleep(50);
      }
    }));
    await stopping;
    assert.deepEqual([...new Set(answers.map((a) => a.status))].filter((s) => ![0, 200, 429, 503].includes(s)), [], 'no 404 or 500 because of the restart');
    if (signal === 'SIGTERM') assert.ok(count(503) > 0, 'refused with "try again" while the backend shuts down');

    await backend.start();
    await fence(`after-${signal}`);
    const rows = backend.rows('SELECT * FROM BotExecution WHERE flowId = ? AND id > ?', flows.burst, from);
    const runs = rows.filter((r) => r.status !== 'dropped');
    assert.deepEqual([...new Set(runs.map((r) => r.status))].filter((s) => s !== 'completed' && s !== 'interrupted'), [], 'nothing is left running');
    const ran = new Set(runs.map((r) => JSON.parse(r.triggerData).webhook_body));
    assert.equal(ran.size, runs.length, 'no call has two executions');
    assert.deepEqual(answers.filter((a) => a.status && (a.status === 200) !== ran.has(a.sent)), [], 'on record are exactly the calls answered with 200, and maybe some without an answer');
    const dropped = rows.filter((r) => r.status === 'dropped').reduce((sum, r) => sum + JSON.parse(r.triggerData).dropped, 0);
    if (signal === 'SIGTERM') assert.ok(dropped >= count(429) && dropped <= count(429) + count(0), `${dropped} dropped on record, ${count(429)} answered with 429`);
    for (const r of runs) {
      const { webhook_body: n } = JSON.parse(r.triggerData);
      const got = [received(n), received(`second ${n}`)];
      if (r.status === 'completed') assert.deepEqual(got, [1, 1], `${n} completed`);
      else assert.ok(got[0] <= 1 && got[1] <= got[0], `${n} interrupted: ${got}`);
    }
    t.diagnostic(`${count(200)} accepted, ${count(429)} dropped, ${count(503)} refused during the shutdown, ${count(0)} without an answer; ${runs.filter((r) => r.status === 'interrupted').length} interrupted`);
  });
}
