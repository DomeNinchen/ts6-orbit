import type { PrismaClient } from '../generated/prisma/client.js';
import { FLOW_VERSIONS_KEPT_DEFAULT, FLOW_VERSIONS_KEPT_MAX, FLOW_VERSIONS_KEPT_MIN } from '@ts6/common';

const KEY_RETENTION = 'bot_log_retention_days';
const KEY_MAX_ROWS = 'bot_log_max_rows';
const KEY_MAX_CONCURRENT = 'bot_flow_max_concurrent';
const KEY_MAX_RUNTIME = 'bot_flow_max_runtime_min';
const KEY_RECORDING_POLL = 'bot_flow_recording_poll_s';
const KEY_VERSIONS_KEPT = 'bot_flow_versions_kept';

export function isValidFlowVersionsKept(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= FLOW_VERSIONS_KEPT_MIN && value <= FLOW_VERSIONS_KEPT_MAX;
}

/**
 * How long one execution may run in total, counted from its start (also across a backend restart,
 * since a Delay can carry it over one); 0 switches the limit off. A day is the most a flow made of
 * 5-minute Delays could reasonably need.
 */
export const BOT_FLOW_MAX_RUNTIME_MIN = 0;
export const BOT_FLOW_MAX_RUNTIME_MAX = 1440;

/**
 * How often the recording triggers read the client list, in seconds (one clientlist per watched
 * virtual server each time). Two is about as fast as is worth asking; a minute is the slowest a
 * recording guard still makes sense with.
 */
export const BOT_FLOW_RECORDING_POLL_MIN = 2;
export const BOT_FLOW_RECORDING_POLL_MAX = 60;

export function isValidRecordingPoll(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= BOT_FLOW_RECORDING_POLL_MIN && value <= BOT_FLOW_RECORDING_POLL_MAX;
}

export function isValidBotFlowMaxRuntime(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= BOT_FLOW_MAX_RUNTIME_MIN && value <= BOT_FLOW_MAX_RUNTIME_MAX;
}

/**
 * Bounds for how long the bot-flow execution history is kept. Every flow run
 * writes one BotExecution row and a handful of BotExecutionLog rows; a flow on
 * a busy event trigger (a client joining, say) can write thousands a day, and
 * nothing deleted them before. A day is the shortest that still shows the last
 * night's runs, a year the longest that makes sense for debug logs. The row cap
 * protects the database from a burst regardless of the days, and is applied to
 * the execution table and the (much larger) log table alike.
 */
export const BOT_LOG_RETENTION_MIN_DAYS = 1;
export const BOT_LOG_RETENTION_MAX_DAYS = 365;
export const BOT_LOG_MAX_ROWS_MIN = 1_000;
export const BOT_LOG_MAX_ROWS_MAX = 1_000_000;

/**
 * How many executions of one flow may run at the same time; a trigger beyond
 * that is dropped and recorded as dropped. It sits with the retention values
 * because it bounds the same execution history and is set on the same card.
 */
export const BOT_FLOW_MAX_CONCURRENT_MIN = 1;
export const BOT_FLOW_MAX_CONCURRENT_MAX = 200;

/** Thirty days and 50 000 rows per table: enough to debug a flow, little enough for a small installation. */
export const BOT_LOG_DEFAULTS = {
  retentionDays: 30,
  maxRows: 50_000,
  maxConcurrentPerFlow: 20,
  maxRuntimeMinutes: 30,
  recordingPollSeconds: 5,
  flowVersionsKept: FLOW_VERSIONS_KEPT_DEFAULT,
} as const;

export interface BotLogSettings {
  retentionDays: number;
  maxRows: number;
  maxConcurrentPerFlow: number;
  /** Longest total runtime of one execution in minutes; 0 = no limit. */
  maxRuntimeMinutes: number;
  /** Seconds between two reads of the client list for the recording triggers. */
  recordingPollSeconds: number;
  /** Saved versions kept per flow (#48); older ones are deleted on the next save. */
  flowVersionsKept: number;
}

export function isValidBotLogRetention(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= BOT_LOG_RETENTION_MIN_DAYS &&
    value <= BOT_LOG_RETENTION_MAX_DAYS
  );
}

export function isValidBotLogMaxRows(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= BOT_LOG_MAX_ROWS_MIN &&
    value <= BOT_LOG_MAX_ROWS_MAX
  );
}

export function isValidBotFlowMaxConcurrent(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= BOT_FLOW_MAX_CONCURRENT_MIN &&
    value <= BOT_FLOW_MAX_CONCURRENT_MAX
  );
}

export async function getBotLogSettings(prisma: PrismaClient): Promise<BotLogSettings> {
  const rows = await prisma.appSetting.findMany({ where: { key: { in: [KEY_RETENTION, KEY_MAX_ROWS, KEY_MAX_CONCURRENT, KEY_MAX_RUNTIME, KEY_RECORDING_POLL, KEY_VERSIONS_KEPT] } } });
  const stored = new Map(rows.map((r) => [r.key, r.value]));

  // A stored value that is no longer allowed (a bound that moved in an update,
  // a hand-edited row) falls back to the default instead of running the pruner
  // with something it was never meant to run with.
  const retention = Number(stored.get(KEY_RETENTION));
  const maxRows = Number(stored.get(KEY_MAX_ROWS));
  const maxConcurrent = Number(stored.get(KEY_MAX_CONCURRENT));
  const maxRuntime = stored.has(KEY_MAX_RUNTIME) ? Number(stored.get(KEY_MAX_RUNTIME)) : Number.NaN;
  const recordingPoll = Number(stored.get(KEY_RECORDING_POLL));
  const versionsKept = Number(stored.get(KEY_VERSIONS_KEPT));
  return {
    retentionDays: isValidBotLogRetention(retention) ? retention : BOT_LOG_DEFAULTS.retentionDays,
    maxRows: isValidBotLogMaxRows(maxRows) ? maxRows : BOT_LOG_DEFAULTS.maxRows,
    maxConcurrentPerFlow: isValidBotFlowMaxConcurrent(maxConcurrent) ? maxConcurrent : BOT_LOG_DEFAULTS.maxConcurrentPerFlow,
    maxRuntimeMinutes: isValidBotFlowMaxRuntime(maxRuntime) ? maxRuntime : BOT_LOG_DEFAULTS.maxRuntimeMinutes,
    recordingPollSeconds: isValidRecordingPoll(recordingPoll) ? recordingPoll : BOT_LOG_DEFAULTS.recordingPollSeconds,
    flowVersionsKept: isValidFlowVersionsKept(versionsKept) ? versionsKept : BOT_LOG_DEFAULTS.flowVersionsKept,
  };
}

export async function setBotLogSettings(prisma: PrismaClient, values: BotLogSettings): Promise<BotLogSettings> {
  const pairs: Array<[string, string]> = [
    [KEY_RETENTION, String(values.retentionDays)],
    [KEY_MAX_ROWS, String(values.maxRows)],
    [KEY_MAX_CONCURRENT, String(values.maxConcurrentPerFlow)],
    [KEY_MAX_RUNTIME, String(values.maxRuntimeMinutes)],
    [KEY_RECORDING_POLL, String(values.recordingPollSeconds)],
    [KEY_VERSIONS_KEPT, String(values.flowVersionsKept)],
  ];
  await prisma.$transaction(
    pairs.map(([key, value]) =>
      prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } }),
    ),
  );
  return values;
}
