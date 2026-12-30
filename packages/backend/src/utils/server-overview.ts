import type { VirtualServerOverview } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { BandwidthSampler } from '../ts-client/bandwidth-sampler.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { TSApiError } from '../middleware/error-handler.js';
import { countOnline, filterNeedsDetails, getOnlineCountFilter } from './online-count.js';

/** How long a panel waits for a server that accepts the request but never answers it. */
const ANSWER_TIMEOUT_MS = 10_000;

export interface OverviewSources {
  prisma: PrismaClient;
  pool: Pick<ConnectionPool, 'getClient'>;
  sampler: Pick<BandwidthSampler, 'ensureSampling' | 'getLatest'>;
  ownBotUids: () => Set<string>;
}

async function readStats(from: OverviewSources, client: WebQueryClient, configId: number, sid: number): Promise<VirtualServerOverview['stats']> {
  const filter = await getOnlineCountFilter(from.prisma, configId, sid, 'dashboard');
  from.sampler.ensureSampling(configId, sid);
  const [answer, clients, sample] = await Promise.all([
    client.execute(sid, 'serverinfo'),
    // serverinfo has the plain number already; only the admin's filter needs to know who is there.
    filterNeedsDetails(filter) ? client.execute(sid, 'clientlist', { '-groups': '', '-uid': '' }) : null,
    from.sampler.getLatest(configId, sid),
  ]);
  const info = Array.isArray(answer) ? answer[0] : answer;
  return {
    onlineUsers: clients
      ? countOnline(Array.isArray(clients) ? clients : [], filter, from.ownBotUids())
      : Math.max(0, Number(info.virtualserver_clientsonline) - Number(info.virtualserver_queryclientsonline)) || 0,
    maxClients: Number(info.virtualserver_maxclients) || 0,
    channelCount: Number(info.virtualserver_channelsonline) || 0,
    uptime: Number(info.virtualserver_uptime) || 0,
    ping: sample?.ping ?? -1,
    version: String(info.virtualserver_version ?? ''),
  };
}

async function readAll(from: OverviewSources, configId: number): Promise<VirtualServerOverview[]> {
  const client = from.pool.getClient(configId);
  const list = await client.execute(0, 'serverlist');
  return Promise.all((Array.isArray(list) ? list : []).map(async (vs): Promise<VirtualServerOverview> => {
    const sid = Number(vs.virtualserver_id);
    const known = { sid, name: String(vs.virtualserver_name ?? ''), port: Number(vs.virtualserver_port) };
    if (vs.virtualserver_status !== 'online') return { ...known, state: 'stopped', stats: null };
    // An API key may be good for one virtual server and refused on the next; no answer at all concerns the whole connection.
    try {
      return { ...known, state: 'online', stats: await readStats(from, client, configId, sid) };
    } catch (err) {
      if (!(err instanceof TSApiError) || err.code === -1) throw err;
      const { code, message: details, failedPermission } = err;
      return { ...known, state: 'unknown', failure: { error: 'TeamSpeak API Error', code, details, failedPermission }, stats: null };
    }
  }));
}

const running = new Map<number, Promise<VirtualServerOverview[]>>();

/**
 * Every virtual server of one connection with its figures; the caller leaves out what the user may
 * not see. One read per connection at a time, shared by everyone who asks meanwhile: a connection
 * sends its commands one after another, so requests to a server that hangs would only pile up.
 */
export async function readServerOverview(from: OverviewSources, configId: number, timeoutMs = ANSWER_TIMEOUT_MS): Promise<VirtualServerOverview[]> {
  let read = running.get(configId);
  if (!read) {
    read = readAll(from, configId).finally(() => running.delete(configId));
    running.set(configId, read);
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TSApiError(-1, 'The TeamSpeak server did not answer in time')), timeoutMs);
  });
  return Promise.race([read, timeout]).finally(() => clearTimeout(timer));
}
