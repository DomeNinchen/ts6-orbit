import type { FlowMetrics, FlowMetricsRow } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { getBotLogSettings } from './bot-log-settings.js';

const DAY_MS = 24 * 60 * 60 * 1_000;
const WINDOWS_DAYS = [1, 7, 30];

type Counts = Record<'runs' | 'completed' | 'failed' | 'stopped' | 'dropped', bigint | number | null> & { avgMs: number | null };

/** What the execution history says about one flow over the last day, week and 30 days, by when a run started. */
export async function flowMetrics(prisma: PrismaClient, flowId: number, now = Date.now()): Promise<FlowMetrics> {
  const { retentionDays, maxRows } = await getBotLogSettings(prisma);
  // The same boundary the pruner deletes below (see pruneBotLogs): with that many rows, older runs are gone or about to be.
  const boundary = await prisma.botExecution.findFirst({ orderBy: { id: 'desc' }, skip: maxRows - 1, select: { startedAt: true } });
  // shortcut: a retention raised a few days ago is taken at its new value, although the runs pruned before stay gone.
  const since = Math.max(now - retentionDays * DAY_MS, boundary?.startedAt.getTime() ?? 0);

  const rows = await Promise.all(WINDOWS_DAYS.map(async (days): Promise<FlowMetricsRow> => {
    const from = now - days * DAY_MS;
    // A dropped row stands for a minute of dropped triggers, not for a run (see BotEngine.recordDrop).
    const [c] = await prisma.$queryRaw<Counts[]>`
      SELECT COUNT(*) FILTER (WHERE status <> 'dropped') AS runs,
             COUNT(*) FILTER (WHERE status = 'completed') AS completed,
             COUNT(*) FILTER (WHERE status = 'failed') AS failed,
             COUNT(*) FILTER (WHERE status IN ('cancelled', 'interrupted')) AS stopped,
             SUM(CASE WHEN status = 'dropped' THEN COALESCE(json_extract(triggerData, '$.dropped'), 1) END) AS dropped,
             AVG((julianday(endedAt) - julianday(startedAt)) * 86400000) FILTER (WHERE status IN ('completed', 'failed')) AS avgMs
      FROM BotExecution WHERE flowId = ${flowId} AND startedAt >= ${new Date(from)}`;
    return {
      days, partial: since > from,
      runs: Number(c.runs), completed: Number(c.completed), failed: Number(c.failed), stopped: Number(c.stopped),
      dropped: Number(c.dropped ?? 0), avgMs: c.avgMs === null ? null : Math.round(c.avgMs),
    };
  }));
  return { rows, since: rows.some((r) => r.partial) ? new Date(since).toISOString() : null };
}
