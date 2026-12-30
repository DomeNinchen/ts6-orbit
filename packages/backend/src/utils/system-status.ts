import path from 'path';
import type { SystemFlowRow, SystemSshRow, SystemStatus } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { BotEngine } from '../bot-engine/engine.js';
import type { TsLoginJournal } from '../ts-client/ts-login-journal.js';
import { databaseBytes, databaseFile, freeBytes } from './backups.js';
import { sidecarStep } from './connection-diagnosis.js';
import { fetchRunningSidecarVersion, readOwnVersion } from './update-check.js';

const CPU_SAMPLE_MS = 5_000;
const DAY_MS = 24 * 60 * 60 * 1_000;

let cpuPercent: number | null = null;

/** Measures the process's CPU time every few seconds, so a reading covers the last moments and not the time since the last visit. */
export function startCpuSampler(): void {
  let last = { cpu: process.cpuUsage(), at: performance.now() };
  setInterval(() => {
    const at = performance.now();
    const { user, system } = process.cpuUsage(last.cpu);
    cpuPercent = Math.round((user + system) / (at - last.at)) / 10; // µs per ms, in tenths of a percent
    last = { cpu: process.cpuUsage(), at };
  }, CPU_SAMPLE_MS).unref();
}

/** Why the database cannot be read; null when it can. Reads a table: a bare `SELECT 1` never touches the file. */
async function databaseError(prisma: PrismaClient): Promise<string | null> {
  try {
    await prisma.appSetting.findFirst({ select: { key: true } });
    return null;
  } catch (err: any) {
    return String(err?.message ?? err).trim().split('\n').pop()!;
  }
}

export async function isReady(prisma: PrismaClient | undefined, engine: BotEngine | undefined): Promise<boolean> {
  return !!prisma && !!engine?.isRunning && (await databaseError(prisma)) === null;
}

type Dropped = Pick<SystemFlowRow, 'configId' | 'sid'> & { count: number };

/** Triggers dropped since then. A 'dropped' row stands for a minute of them and carries their number. */
async function droppedSince(prisma: PrismaClient, since: Date): Promise<Dropped[]> {
  const rows = await prisma.botExecution.findMany({
    where: { status: 'dropped', startedAt: { gte: since } },
    select: { triggerData: true, flow: { select: { serverConfigId: true, virtualServerId: true } } },
  });
  return rows.map(({ triggerData, flow }) => ({
    configId: flow.serverConfigId, sid: flow.virtualServerId, count: Number(JSON.parse(triggerData ?? '{}').dropped) || 1,
  }));
}

/** The totals, and the same figures for each virtual server that has any. */
export function flowFigures(flows: ReturnType<BotEngine['flowServers']>, dropped: Dropped[]): Pick<SystemStatus['flowEngine'], 'flows' | 'dropped24h' | 'servers'> {
  const servers = new Map<string, SystemFlowRow>();
  const rowOf = ({ configId, sid }: { configId: number; sid: number }) => {
    const key = `${configId}:${sid}`;
    const row = servers.get(key) ?? { configId, sid, flows: 0, dropped24h: 0 };
    servers.set(key, row);
    return row;
  };
  for (const flow of flows) rowOf(flow).flows++;
  for (const d of dropped) rowOf(d).dropped24h += d.count;
  return { flows: flows.length, dropped24h: dropped.reduce((sum, d) => sum + d.count, 0), servers: [...servers.values()] };
}

async function sidecarStatus(): Promise<SystemStatus['sidecar']> {
  const step = await sidecarStep(process.env.SIDECAR_URL);
  if (step.status === 'skipped') return { state: 'disabled', version: null };
  if (step.status === 'failed') return { state: 'off', version: null, detail: step.detail };
  return { state: 'running', version: await fetchRunningSidecarVersion() };
}

/** One row per virtual server that a flow or the journal looks after, and one for every other enabled connection. */
export function sshRows(
  connections: { id: number; name: string }[],
  flows: ReturnType<BotEngine['sshStatus']>,
  journal: ReturnType<TsLoginJournal['status']>,
): SystemSshRow[] {
  const none = { state: 'unused' as const };
  return connections.flatMap(({ id, name }) => {
    const mine = { flows: flows.filter((f) => f.configId === id), journal: journal.filter((j) => j.configId === id) };
    const sids = [...new Set([...mine.flows.map((f) => f.sid), ...mine.journal.map((j) => j.virtualServerId).filter((sid) => sid > 0)])].sort((a, b) => a - b);
    return (sids.length ? sids : [null]).map((sid) => ({
      configId: id,
      connectionName: name,
      sid,
      flows: mine.flows.find((f) => f.sid === sid)?.flows ?? { ...none, commandListeners: 0, commandListenersConnected: 0 },
      // Row 0 is the whole connection, when the journal could not look for its virtual servers.
      journal: (mine.journal.find((j) => j.virtualServerId === sid) ?? mine.journal.find((j) => j.virtualServerId === 0))?.ssh ?? none,
    }));
  });
}

export async function systemStatus(prisma: PrismaClient, engine: BotEngine, journal: TsLoginJournal): Promise<SystemStatus> {
  const [error, sidecar] = await Promise.all([databaseError(prisma), sidecarStatus()]);
  // A database that cannot be read has no figures; the rest of the page still says what it can.
  const [dropped, connections] = error !== null ? [[], []] : await Promise.all([
    droppedSince(prisma, new Date(Date.now() - DAY_MS)),
    prisma.tsServerConfig.findMany({ where: { enabled: true }, select: { id: true, name: true }, orderBy: { id: 'asc' } }),
  ]);
  return {
    database: { reachable: error === null, ...(error !== null && { error }), sizeBytes: databaseBytes(), freeBytes: freeBytes(path.dirname(databaseFile())) },
    flowEngine: { running: engine.isRunning, ...flowFigures(engine.flowServers(), dropped) },
    sidecar,
    ssh: sshRows(connections, engine.sshStatus(), journal.status()),
    process: { version: readOwnVersion(), uptimeSeconds: Math.round(process.uptime()), rssBytes: process.memoryUsage.rss(), cpuPercent },
  };
}
