import type { PrismaClient } from '../generated/prisma/client.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { syncComplaints } from './moderation-complaints.js';
import { deliverWaiting, waitingWarnings } from './moderation-notices.js';
import { waitingAnswers } from './tickets.js';

/** One pass: the messages that wait for their client (warnings, answers to tickets), then the complaints of every running virtual server. */
export async function moderationPass(prisma: PrismaClient, pool: Pick<ConnectionPool, 'tryGetClient'>): Promise<void> {
  const configs = await prisma.tsServerConfig.findMany({ select: { id: true } });
  const running = (await Promise.all(configs.map(async ({ id: serverConfigId }) => {
    const client = pool.tryGetClient(serverConfigId);
    // Unreachable: the connection itself shows that, and the next pass tries again.
    const servers = await client?.execute(0, 'serverlist').catch(() => null) as Array<Record<string, unknown>> | null | undefined;
    // Not a stopped one: asking it would start it halfway.
    return (client && Array.isArray(servers) ? servers : []).filter((s) => String(s.virtualserver_status) === 'online')
      .map((s) => ({ client: client!, vs: { serverConfigId, sid: Number(s.virtualserver_id) } }));
  }))).flat();
  await deliverWaiting(pool, new Set(running.map(({ vs }) => `${vs.serverConfigId}:${vs.sid}`)), [...await waitingWarnings(prisma), ...await waitingAnswers(prisma)]);
  for (const { client, vs } of running) await syncComplaints(prisma, client, vs);
}

export function startModerationJob(prisma: PrismaClient, pool: ConnectionPool): { stop(): Promise<void> } {
  const tickMs = Number(process.env.MODERATION_TICK_MS) > 0 ? Number(process.env.MODERATION_TICK_MS) : 60_000;
  let running: Promise<void> | null = null;
  const tick = () => {
    running ??= moderationPass(prisma, pool)
      .catch((err) => console.warn(`[Moderation] Pass failed: ${err.message}`))
      .finally(() => { running = null; });
  };
  tick();
  const timer = setInterval(tick, tickMs);
  timer.unref?.();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
