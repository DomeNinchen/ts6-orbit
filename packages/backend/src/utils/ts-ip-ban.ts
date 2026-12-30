import path from 'path';
import { fileURLToPath } from 'url';
import { Worker } from 'worker_threads';
import {
  banRuleValue,
  checkBans,
  toBan,
  type Ban,
  type ConnectionJournalPage,
  type CreateTsBanRequest,
  type StartBanWorker,
  type TsBanOutcome,
  type TsBanResult,
} from '@ts6/common';
import { ConnectionUnavailableError, TSApiError } from '../middleware/error-handler.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { parseBanDuration, parseBanReason } from './ip-bans.js';

type Row = Record<string, string>;
const rowsOf = (result: unknown): Row[] => (Array.isArray(result) ? (result as Row[]) : []);

/**
 * Bans an address on a TeamSpeak server from the connection journal: one `banadd` per virtual
 * server, with the address as an exact, escaped rule (`^1\.2\.3\.4$` - TeamSpeak reads the value
 * as a regular expression that has to match the whole address). The ban is TeamSpeak's own;
 * it shows up on the Bans page and is lifted there.
 */
export async function banOnTeamSpeak(pool: ConnectionPool, request: CreateTsBanRequest, ip: string): Promise<TsBanResult> {
  const client = pool.tryGetClient(request.configId);
  if (!client) throw new ConnectionUnavailableError(request.configId);
  const duration = parseBanDuration(request.duration);
  const reason = parseBanReason(request.reason);
  const nickname = typeof request.nickname === 'string' ? request.nickname.slice(0, 100) : '';

  let serverIds: number[];
  if (request.virtualServerId === 'all') {
    const list = rowsOf(await client.execute(0, 'serverlist'));
    serverIds = list.map((r) => Number(r.virtualserver_id)).filter((id) => Number.isInteger(id) && id > 0);
  } else {
    serverIds = [request.virtualServerId];
  }

  const rule = banRuleValue('ip', { uid: '', nickname: '', lastIp: ip });
  const outcomes: TsBanOutcome[] = [];
  for (const sid of serverIds) {
    try {
      const created = rowsOf(await client.executePost(sid, 'banadd', {
        ip: rule,
        time: duration,
        banreason: reason ?? undefined,
        lastnickname: nickname || undefined,
      }));
      const banid = Number(created[0]?.banid);
      outcomes.push({ virtualServerId: sid, status: 'created', ...(Number.isFinite(banid) ? { banid } : {}) });
    } catch (err) {
      if (!(err instanceof TSApiError)) throw err;
      outcomes.push({ virtualServerId: sid, status: 'failed', message: err.message });
    }
  }
  return { outcomes };
}

/** What the journal's badge asks about a row: is this client banned on the virtual server it was on? */
export interface TsBanQuery {
  configId: number;
  virtualServerId: number;
  serverName: string | null;
  ip: string;
  uid: string;
  nickname: string;
}

export interface TsBanAnswer {
  /** For each query: true / false, or null when it is not known: the ban list could not be read, or rules were left out. */
  states: Array<boolean | null>;
  unchecked: NonNullable<ConnectionJournalPage['uncheckedBans']>;
  untried: number;
}

const startBanWorker: StartBanWorker = (job, onAnswer, onError) => {
  const worker = new Worker(path.join(path.dirname(fileURLToPath(import.meta.url)), 'ban-check-worker.js'), { workerData: job });
  worker.on('message', onAnswer);
  worker.on('error', onError);
  return () => { void worker.terminate(); };
};

const CACHE_MS = 30_000;
const FAILED_CACHE_MS = 15_000;
/** The journal list must not wait long for a server that does not answer. */
const ASK_TIMEOUT_MS = 3_000;
/** Nor for the patterns of all the servers on one page together; the browser waits 15 seconds for the list. */
const CHECK_LIMIT_MS = 5_000;

/**
 * The ban lists of the virtual servers the journal's rows come from, read at most once per
 * server in half a minute, so the page's refresh every 15 seconds does not ask TeamSpeak each time.
 * A rule counts for a row the way TeamSpeak applies it (address and nickname are whole-value
 * regular expressions, the unique ID is compared as it is), so a ban set on the Bans page shows up too.
 */
export class TsBanLookup {
  private cache = new Map<string, { at: number; ttl: number; rules: Ban[] | null }>();
  private inflight = new Map<string, Promise<Ban[] | null>>();

  constructor(private pool: ConnectionPool) {}

  private key(configId: number, sid: number): string {
    return `${configId}:${sid}`;
  }

  /** After a ban was set or lifted from here, the next look asks again. */
  invalidate(configId?: number): void {
    for (const key of this.cache.keys()) {
      if (configId === undefined || key.startsWith(`${configId}:`)) this.cache.delete(key);
    }
  }

  private async rulesFor(configId: number, sid: number): Promise<Ban[] | null> {
    const key = this.key(configId, sid);
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < cached.ttl) return cached.rules;
    const running = this.inflight.get(key);
    if (running) return running;

    const client = this.pool.tryGetClient(configId);
    if (!client) return null;
    const task = (async () => {
      try {
        const rows = rowsOf(await Promise.race([
          client.execute(sid, 'banlist'),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ASK_TIMEOUT_MS).unref?.()),
        ]));
        const rules = rows.map((row) => toBan(row));
        this.cache.set(key, { at: Date.now(), ttl: CACHE_MS, rules });
        return rules;
      } catch {
        this.cache.set(key, { at: Date.now(), ttl: FAILED_CACHE_MS, rules: null });
        return null;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, task);
    return task;
  }

  async check(queries: Array<TsBanQuery | null>): Promise<TsBanAnswer> {
    const answer: TsBanAnswer = { states: queries.map(() => null), unchecked: [], untried: 0 };
    const servers = new Map<string, Array<{ q: TsBanQuery; at: number }>>();
    queries.forEach((q, at) => {
      if (!q) return;
      const key = this.key(q.configId, q.virtualServerId);
      servers.set(key, [...(servers.get(key) ?? []), { q, at }]);
    });
    const lists = await Promise.all(Array.from(servers.values(), async (rows) => (
      { rows, rules: await this.rulesFor(rows[0].q.configId, rows[0].q.virtualServerId) }
    )));
    const until = Date.now() + CHECK_LIMIT_MS;
    // One server after the other, so that one page never starts more than one worker at a time.
    for (const { rows, rules } of lists) {
      if (!rules) continue;
      const profiles = rows.map(({ q }) => ({ uid: q.uid, nickname: q.nickname, lastIp: q.ip }));
      const { matches, unchecked, untried, error } = await checkBans(rules, profiles, startBanWorker, until).result;
      const rest = unchecked.length > 0 || untried.length > 0 ? null : false;
      rows.forEach(({ at }, i) => { answer.states[at] = matches[i].length > 0 || rest; });
      for (const { banid } of unchecked) answer.unchecked.push({ banid, serverName: rows[0].q.serverName });
      if (error) console.warn(`[ConnectionJournal] Could not check the bans of ${rows[0].q.serverName ?? 'a virtual server'}: ${error.message}`);
      else answer.untried += untried.length;
    }
    return answer;
  }
}
