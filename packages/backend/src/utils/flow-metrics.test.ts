import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBotRoutes } from '../routes/bot-routes.test-helpers.js';
import { flowMetrics } from './flow-metrics.js';

const H = 3_600_000;

test('metrics of one flow: outcomes per period, dropped triggers, mean time, and where the history ends', async () => {
  await withBotRoutes(async ({ prisma, send }) => {
    const now = Date.now();
    const flow = async (name: string) => (await prisma.botFlow.create({ data: { name, flowData: '{}', serverConfigId: 1 } })).id;
    const id = await flow('A');
    const other = await flow('B');
    const run = (status: string, hoursAgo: number, ms: number | null, flowId = id, triggerData: string | null = null) =>
      prisma.botExecution.create({ data: { flowId, triggeredBy: 'timer', status, triggerData, startedAt: new Date(now - hoursAgo * H), endedAt: ms === null ? null : new Date(now - hoursAgo * H + ms) } });
    await run('completed', 1, 1000);
    await run('failed', 2, 3000);
    await run('cancelled', 3, 500_000);
    await run('running', 0.1, null);
    await run('dropped', 4, null, id, '{"dropped":7}');
    await run('completed', 25, 8000);
    await run('interrupted', 26, 900_000);
    await run('dropped', 30, null, id, '{"dropped":5}');
    await run('completed', 24 * 8, 0);
    await run('completed', 24 * 31, 77_000);
    await run('failed', 1, 60_000, other);

    const m = await flowMetrics(prisma, id, now);
    assert.deepEqual(m.rows, [
      { days: 1, partial: false, runs: 4, completed: 1, failed: 1, stopped: 1, dropped: 7, avgMs: 2000 },
      { days: 7, partial: false, runs: 6, completed: 2, failed: 1, stopped: 2, dropped: 12, avgMs: 4000 },
      { days: 30, partial: false, runs: 7, completed: 3, failed: 1, stopped: 2, dropped: 12, avgMs: 3000 },
    ]);
    assert.equal(m.since, null);
    assert.deepEqual((await flowMetrics(prisma, await flow('never ran'), now)).rows[0], { days: 1, partial: false, runs: 0, completed: 0, failed: 0, stopped: 0, dropped: 0, avgMs: null });

    // Kept for five days only: the longer periods say so.
    await prisma.appSetting.create({ data: { key: 'bot_log_retention_days', value: '5' } });
    const short = await flowMetrics(prisma, id, now);
    assert.deepEqual([short.rows.map((r) => r.partial), short.since], [[false, true, true], new Date(now - 5 * 24 * H).toISOString()]);

    // At the row limit the history begins at the oldest row that stays.
    const at = new Date(now - 2 * H);
    await prisma.appSetting.create({ data: { key: 'bot_log_max_rows', value: '1000' } });
    await prisma.botExecution.createMany({ data: Array.from({ length: 1000 }, () => ({ flowId: other, triggeredBy: 'timer', status: 'completed', startedAt: at, endedAt: at })) });
    const full = await flowMetrics(prisma, id, now);
    assert.deepEqual([full.rows.map((r) => r.partial), full.since], [[true, true, true], at.toISOString()]);

    assert.equal((await send('GET', `/${id}/metrics`, undefined, true)).status, 200);
    assert.equal((await send('GET', '/999999/metrics')).status, 404);
    const plan = await prisma.$queryRawUnsafe<{ detail: string }[]>("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM BotExecution WHERE flowId = 1 AND startedAt >= '2026'");
    assert.match(plan[0].detail, /BotExecution_flowId_startedAt_idx/);
  });
});
