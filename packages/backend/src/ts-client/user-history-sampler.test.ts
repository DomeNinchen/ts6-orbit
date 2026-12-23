import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UserHistorySampler } from './user-history-sampler.js';

test('history reads run one after another, and timers get their turn in between', async () => {
  let running = 0;
  let most = 0;
  let ticks = 0;
  const ticksAtStart: number[] = [];
  const prisma = {
    tsServerConfig: {
      findUnique: async ({ where }: { where: { id: number } }) => {
        ticksAtStart.push(ticks);
        most = Math.max(most, ++running);
        const until = Date.now() + 20; // blocks, as reading a month from SQLite does
        while (Date.now() < until);
        await null;
        running--;
        if (where.id === 2) throw new Error('locked');
        return null;
      },
    },
  };
  const sampler = new UserHistorySampler({} as any, prisma as any);
  const timer = setInterval(() => ticks++, 5);
  const results = await Promise.allSettled([sampler.getHistory(1, 1, '31d'), sampler.getHistory(2, 1, '31d'), sampler.getMetricHistory(3, 1, 'ping', '31d')]);
  clearInterval(timer);

  assert.equal(most, 1);
  // The one that failed does not hold up the next.
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.ok(ticksAtStart[0] < ticksAtStart[1] && ticksAtStart[1] < ticksAtStart[2], `ticks at the start of each read: ${ticksAtStart}`);
});
