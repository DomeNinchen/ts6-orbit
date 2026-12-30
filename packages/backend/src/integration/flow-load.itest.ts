// A defined load on the flow engine: real webhook calls and real TeamSpeak events, the real backend with its database,
// and a TeamSpeak user who gets one message per execution. Everything sent has to be either carried out or counted as dropped.
import { after, before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { message, onWebhook, sleep, startBackend, until, type Node } from './backend.js';
import { connectUser, raiseFloodLimits, SID, testServer, ts } from './live-server.js';

/** What a flow may run at once unless the admin sets something else (bot_flow_max_concurrent). */
const LIMIT = 20;
let backend: Awaited<ReturnType<typeof startBackend>>;
let user: Awaited<ReturnType<typeof connectUser>>;
let writer: Awaited<ReturnType<typeof connectUser>>;
const flows = {} as Record<'steady' | 'crowded' | 'events', number>;

const runs = (flow: number) => backend.rows("SELECT * FROM BotExecution WHERE flowId = ? AND status != 'dropped'", flow);
const finished = (flow: number) => until(() => runs(flow), (r) => r.length > 0 && r.every((x) => x.endedAt), 'the end of all executions');
const twice = (list: string[]) => list.filter((m, i) => list.indexOf(m) !== i);
const ms = (when: string | number) => new Date(when).getTime();

/** Median, 95th percentile and the longest one, and how many ran at the same time at most. */
function timing(rows: any[]) {
  const times = rows.map((r) => ms(r.endedAt) - ms(r.startedAt)).sort((a, b) => a - b);
  const steps = rows.flatMap((r) => [[ms(r.startedAt), 1], [ms(r.endedAt), -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let now = 0, peak = 0;
  for (const [, step] of steps) peak = Math.max(peak, now += step);
  return { median: times[times.length >> 1], p95: times[Math.floor(times.length * 0.95)], longest: times.at(-1)!, peak };
}
function report(t: TestContext, sent: number, dropped: number, since: number, rows: any[]) {
  const time = timing(rows);
  t.diagnostic(`${sent} sent in ${((Date.now() - since) / 1000).toFixed(1)} s: ${rows.length} accepted, ${dropped} dropped; run time median ${time.median} ms, 95 % below ${time.p95} ms, longest ${time.longest} ms; at most ${time.peak} at once`);
  return time;
}

before(async () => {
  await raiseFloodLimits();
  user = await connectUser('Load user');
  writer = await connectUser('Load writer');
  const { virtualserver_default_server_group: sgid } = (await ts.execute(SID, 'serverinfo'))[0];
  await ts.execute(SID, 'servergroupaddperm', { sgid, permsid: 'b_client_server_textmessage_send', permvalue: 1, permnegated: 0, permskip: 0 });
  backend = await startBackend();
  const server = await backend.addServer('load', testServer(1).webqueryPort);
  const flow = (name: string, trigger: Node, text: string) => backend.addFlow(name, server, [trigger, message(user.clid, text)]);
  flows.steady = await flow('Steady', onWebhook('steady'), 'steady {{event.webhook_body}}');
  flows.crowded = await flow('Crowded', onWebhook('crowded'), 'crowded {{event.webhook_body}}');
  flows.events = await flow('Events', { type: 'trigger_event', label: 'Chat', config: { eventName: 'notifytextmessage' } }, 'event {{event.msg}}');
});
after(async () => {
  await backend?.close();
  await user?.close();
  await writer?.close();
  ts.destroy();
});

test('300 webhook calls from 10 callers who each wait for the outcome: none is dropped', async (t) => {
  const since = Date.now();
  let next = 0;
  await Promise.all(Array.from({ length: 10 }, async () => {
    while (next < 300) {
      const body = { n: next++ };
      assert.deepEqual(await backend.call('steady', body), { status: 200, body: { triggered: 1, dropped: 0 } });
      await until(() => user.messages.includes(`steady ${JSON.stringify(body)}`), Boolean, `message ${body.n}`);
    }
  }));
  const rows = await finished(flows.steady);
  assert.equal(rows.length, 300);
  assert.deepEqual([...new Set(rows.map((r) => r.status))], ['completed']);
  assert.deepEqual(twice(user.messages), []);
  assert.ok(report(t, 300, 0, since, rows).longest < 5000);
});

test('1000 webhook calls, 40 at a time and refused ones after a moment: accepted and dropped add up, the accepted ones run once, and the backend goes on answering', async (t) => {
  const since = Date.now();
  let next = 0, loading = true, slowest = 0;
  const statuses: number[] = [];
  const health = (async () => {
    while (loading) { const asked = Date.now(); await backend.api('GET', '/bots'); slowest = Math.max(slowest, Date.now() - asked); }
  })();
  await Promise.all(Array.from({ length: 40 }, async () => {
    while (next < 1000) {
      const { status, body } = await backend.call('crowded', { n: next++ });
      assert.deepEqual(body, status === 200 ? { triggered: 1, dropped: 0 } : { triggered: 0, dropped: 1 });
      statuses.push(status);
      if (status === 429) await sleep(50);
    }
  }));
  loading = false;
  await health;
  const rows = await finished(flows.crowded);
  const [accepted, dropped] = [200, 429].map((s) => statuses.filter((x) => x === s).length);
  assert.equal(accepted + dropped, 1000);
  assert.ok(dropped > 0, 'more came in than the flow may run at once');
  assert.equal(rows.length, accepted);
  assert.deepEqual([...new Set(rows.map((r) => r.status))], ['completed']);
  const got = await until(() => user.messages.filter((m) => m.startsWith('crowded')), (m) => m.length >= accepted, 'the messages');
  assert.deepEqual([got.length, twice(got)], [accepted, []]);
  const time = report(t, 1000, dropped, since, rows);
  assert.equal(time.peak, LIMIT);
  assert.ok(time.longest < 5000);
  t.diagnostic(`the list of flows took ${slowest} ms at most meanwhile`);
  assert.ok(slowest < 2000);
});

test('500 chat messages on TeamSpeak, 50 at a time: every event is carried out or counted as dropped, also across the end of the backend', async (t) => {
  let sent = 0;
  const say = async (msg: string) => { sent++; assert.deepEqual(await writer.send('sendtextmessage', { targetmode: 3, target: 1, msg }), { id: 0 }); };
  /** Says something new until the newest has gone all the way through the flow: the events before it are then through as well. */
  const throughTheFlow = (what: string) => until(async () => { const text = `${what}-${sent}`; await say(text); await sleep(500); return user.messages.includes(`event ${text}`); }, Boolean, `the event ${what}`);
  await throughTheFlow('ready');
  sent = (await finished(flows.events)).length; // what came before the backend listened does not count
  const since = Date.now();
  let next = 0;
  await Promise.all(Array.from({ length: 50 }, async () => { while (next < 500) await say(`chat-${next++}`); }));
  await throughTheFlow('last');
  const rows = await finished(flows.events);
  await backend.stop('SIGTERM');
  const counted = backend.rows("SELECT triggerData, flowId FROM BotExecution WHERE status = 'dropped'");
  const dropped = (flow: number) => counted.filter((r) => r.flowId === flow).reduce((sum, r) => sum + JSON.parse(r.triggerData).dropped, 0);
  assert.equal(rows.length + dropped(flows.events), sent);
  const got = user.messages.filter((m) => m.startsWith('event'));
  assert.deepEqual([got.length, twice(got)], [rows.length, []]);
  assert.ok(report(t, sent, dropped(flows.events), since, rows).peak <= LIMIT);
  // The calls refused with 429 before are on record too, although only the first one was written at once.
  assert.equal(dropped(flows.crowded), 1000 - backend.rows("SELECT count(*) AS n FROM BotExecution WHERE flowId = ? AND status = 'completed'", flows.crowded)[0].n);
});
