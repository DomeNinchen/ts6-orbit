import { BULK_MAX, TEXT_MESSAGE_MAX_BYTES, utf8Length, type BulkSkipReason, type ServerMessageOutcome, type ServerMessageTarget } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../middleware/error-handler.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { runPerTarget } from './bulk.js';

export function parseServerMessage(body: any): { msg: string; targets: ServerMessageTarget[] } {
  const { msg, targets } = body ?? {};
  if (typeof msg !== 'string' || !msg.trim()) throw new AppError(400, 'A message is required');
  if (utf8Length(msg) > TEXT_MESSAGE_MAX_BYTES) throw new AppError(400, `The message is longer than the ${TEXT_MESSAGE_MAX_BYTES} bytes TeamSpeak takes`);
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > BULK_MAX) throw new AppError(400, `targets must name 1 to ${BULK_MAX} virtual servers`);
  const unique = new Map<string, ServerMessageTarget>();
  for (const t of targets) {
    const { configId, sid } = t ?? {};
    if (![configId, sid].every((n) => Number.isSafeInteger(n) && n > 0)) throw new AppError(400, 'Every target needs a configId and a sid');
    unique.set(`${configId}/${sid}`, { configId, sid });
  }
  return { msg, targets: [...unique.values()] };
}

type VsRow = { virtualserver_id: unknown; virtualserver_name?: unknown; virtualserver_status?: unknown };

/**
 * Sends `msg` to everyone on each target, or with `dryRun` only says what would happen. A server
 * that is not running is never addressed: any query to it would start it as "online virtual".
 */
export async function messageServers(
  prisma: PrismaClient, pool: ConnectionPool, targets: ServerMessageTarget[], msg: string, dryRun: boolean,
): Promise<ServerMessageOutcome[]> {
  const configIds = [...new Set(targets.map((t) => t.configId))];
  const connections = await prisma.tsServerConfig.findMany({ where: { id: { in: configIds } }, select: { id: true, name: true } });
  // Read once per connection; one that does not answer fails its own targets only.
  const lists = new Map(configIds.map((id) => {
    const list = (async () => pool.getClient(id).execute(0, 'serverlist') as Promise<VsRow | VsRow[]>)();
    list.catch(() => {}); // reported per target below
    return [id, list.then((rows) => [rows].flat())] as const;
  }));

  const planned = await Promise.all(targets.map(async ({ configId, sid }, id) => {
    const connection = connections.find((c) => c.id === configId)?.name ?? `#${configId}`;
    const rows = await lists.get(configId)!.catch(() => null);
    const vs = rows?.find((r) => Number(r.virtualserver_id) === sid);
    const reason: BulkSkipReason | undefined = !rows ? undefined : !vs ? 'not-found' : vs.virtualserver_status !== 'online' ? 'server-stopped' : undefined;
    return { id, name: `${connection} / ${vs?.virtualserver_name || `#${sid}`}`, reason };
  }));

  const senders: (string | undefined)[] = [];
  const outcomes = await runPerTarget(planned, async (id) => {
    const { configId, sid } = targets[id];
    await lists.get(configId); // throws why the connection did not answer
    const client = pool.getClient(configId);
    const me = await client.execute(sid, 'whoami');
    senders[id] = String((Array.isArray(me) ? me[0] : me)?.client_nickname ?? '') || undefined;
    if (!dryRun) await client.execute(sid, 'sendtextmessage', { targetmode: 3, msg });
  });
  return outcomes.map((o) => ({ ...o, ...targets[o.id], sender: senders[o.id] }));
}
