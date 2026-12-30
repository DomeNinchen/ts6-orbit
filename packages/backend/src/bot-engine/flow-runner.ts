import type { PrismaClient } from '../generated/prisma/client.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import type { VoiceBotManager } from '../voice/voice-bot-manager.js';
import type { QueueItem } from '../voice/playlist/queue.js';
import { loadBlocklist, songFacts, stationFacts } from '../voice/music-blocklist.js';
import type { RankSystemService } from '../utils/rank-system.js';
import { ExecutionContext, MissingVariableError, VariableTypeError, storedList, type RunHandle } from './context.js';
import type { WebSocketServer } from 'ws';
import type {
  FlowDefinition, FlowNode, FlowEdge, NodeData,
  KickActionData, BanActionData, MoveActionData, MessageActionData,
  PokeActionData, ChannelCreateActionData, ChannelEditActionData, ChannelDeleteActionData,
  GroupAddClientActionData, GroupRemoveClientActionData,
  WebQueryActionData, WebhookActionData, HttpRequestActionData,
  AfkMoverActionData, IdleKickerActionData, PokeGroupActionData, RankCheckActionData, TempChannelCleanupActionData,
  CountOnlineInGroupsActionData, ListMembershipActionData, SupportEnqueueActionData,
  ExclusiveGroupsActionData, ServerNameActionData, InactiveChannelsActionData, InactiveClientsActionData, RankBonusActionData, ChannelPoolActionData,
  TriggerNodeData, ConditionNodeData, DelayNodeData, VariableNodeData, LogNodeData, LoopNodeData, RateLimitNodeData, SwitchNodeData, DebounceNodeData,
  SubflowCallNodeData, SubflowExitNodeData, SubflowStartNodeData, ApprovalNodeData, ApprovalOutcome, FlowApprovalContext,
  ModerationActionKind,
} from '@ts6/common';
import axios, { AxiosError } from 'axios';
import { validateUrl, ssrfSafeAxiosOptions } from '../utils/url-validator.js';
import { ALLOWED_WEBQUERY_COMMANDS } from './command-whitelist.js';
import { isDebugEnabled } from '../utils/debug-flags.js';
import { botFlowAudience, sendToAudience } from '../utils/ws-audience.js';
import { commaListsIntersect } from '../utils/group-match.js';
import { isCountedOnline } from '../utils/online-count.js';
import crypto from 'crypto';
import {
  asVariableType, normalizeVariableValue, SUBFLOW_MAX_DEPTH, isReadOnlyCommand, MASKED_VALUE, secretHostAllowed, SECRET_REF_PATTERN, RETRY_MAX_ATTEMPTS, DEBOUNCE_MAX_SECONDS,FLOW_TEST_MAX_READS, FLOW_TEST_RANK_CHECK_MAX, FLOW_TEST_SIMULATED_ID, readFlowTestResponse, type FlowTestReport,
} from '@ts6/common';
import { FlowTestTrace, FlowTestReadLimit, maskHeaders } from './flow-test-trace.js';
import { RateLimiter, RATE_LIMIT_MAX, RATE_LIMIT_MAX_WINDOW_SECONDS } from './rate-limiter.js';
import { Debouncer, DEBOUNCE_MAX_KEYS } from './debouncer.js';
import { answerLost, isAlreadyDone, isTransientError, retryWaitMs } from './retry.js';
import { triggerHasField } from './trigger-match.js';
import { normalizeFlowData } from './normalize-flow.js';
import { maskSecrets } from '../utils/mask-secrets.js';
import { loadSecrets, maskValues } from '../utils/bot-secrets.js';
import { acquireChannelCreateLock, clientMoveTolerating770 } from '../utils/channel-create-lock.js';
import { banidsOf, isClientUid, kickKind, personOf, recordModeration, recordUnban, whoIs, type ModerationOrigin, type ModerationRecord, type Person } from '../utils/moderation-history.js';
import { isAvailableSupporter, isSupporter, parseClientList, parseSettings as parseSupportSettings } from '../utils/support-queue.js';

// Raised from 100 to give Loop nodes real headroom - a loop at its default
// iteration cap with even a small body (see MAX_LOOP_ITERATIONS_DEFAULT
// below) would otherwise trip this on its own, on a flow that isn't actually
// stuck in infinite recursion. Still bounded, so a genuinely cyclic graph is
// caught, just a bit later.
const MAX_NODE_VISITS = 500;
const MAX_DELAY_MS = 300000; // 5 minutes
/** Exclusive Groups: removals per run, so a wrong order on a big group cannot strip hundreds at once. */
export const EXCLUSIVE_GROUPS_MAX_PER_RUN = 100;
/** TeamSpeak refuses a longer virtualserver_name (1541, measured on 6.0.0-beta14). */
const SERVER_NAME_MAX = 64;
/** Give Rank Time: at most this many hours in one go, either way. */
const RANK_BONUS_HOURS_MAX = 1000;
/** Inactive Channels / Inactive Clients delete (or, in dry run, list) at most this many per run. */
export const INACTIVE_CLEANUP_MAX_PER_RUN = 50;
const CLIENTDBLIST_PAGE = 200; // TeamSpeak's own maximum per call (measured)
// seconds_empty at (about) the server's uptime means "empty since the server started", not a real leave.
const RESTART_SLACK_SECONDS = 60;
const DAY_SECONDS = 86400;
/** Channel Pool: at most this many channels in one pool, and this many kept free. */
export const CHANNEL_POOL_MAX = 50;
export const CHANNEL_POOL_MAX_FREE = 10;
const CHANNEL_NAME_MAX = 40; // TeamSpeak's limit (measured: 41 = 1541)
/** How late a Delay that a restart left waiting may still go on; later than this it is interrupted. */
const MAX_RESUME_LATE_MS = MAX_DELAY_MS;
const MAX_LOOP_ITERATIONS_DEFAULT = 50;
const MAX_LOOP_ITERATIONS_HARD_CAP = 500; // absolute ceiling regardless of node config

/** Whether an execution started at startedAt has run longer than limitMs by now; a limit of 0 is no limit. */
export function runtimeExceeded(startedAt: number, now: number, limitMs: number): boolean {
  return limitMs > 0 && now - startedAt > limitMs;
}

/** A test's forced branch for this node; only for the tested flow's own nodes (a subflow's may have the same ids). */
const forcedBranch = (ctx: ExecutionContext, nodeId: string) => (ctx.depth === 0 ? ctx.trace?.forceBranches.get(nodeId) : undefined);

/** Approval node (#49): where it may not stand, and the most characters of one value it shows. */
export const APPROVAL_NOT_TAIL = 'An Approval node must be the last thing the execution waits on: not inside a Loop, a Subflow, after a Channel Create that moved the bot, or on a branch with another branch still to run';
const APPROVAL_FIELD_MAX = 500;
const POKE_MAX = 100; // TeamSpeak refuses a longer poke (1541, measured)
export const FLOW_OFF_WHILE_WAITING ='Cancelled: the flow was switched off while this execution waited';
export const FLOW_SWITCHED_OFF = 'Cancelled: the flow was switched off';
export const SERVER_SWITCHED_OFF = 'Cancelled: the server connection was switched off';
/** The statuses of an execution that has not ended. */
const OPEN_STATUSES = ['running', 'waiting', 'awaiting_approval'];
/** A timer may fire a touch before the clock says so; past this the time limit is certain to be over. */
const LIMIT_SLACK_MS = 5;
/** The counts these actions leave in temp.*: they set none when there was nothing to look at. */
const ACTION_COUNTS: Record<string, readonly string[]> = {
  afkMover: ['afkMovedCount'], idleKicker: ['idleKickedCount'], pokeGroup: ['pokedCount'], rankCheck: ['rankPromotedCount'],
  tempChannelCleanup: ['tempChannelsDeleted'], exclusiveGroups: ['exclusiveRemoved'], inactiveChannels: ['inactiveChannelsFound', 'inactiveChannelsDeleted'],
};

/**
 * The two WebQuery calls the flow actions make - what they get instead of a client, see FlowRunner.gatedClient. `raw` is
 * the same without the gate, for commands that must follow one already sent (putting the query client back where it was).
 */
type FlowQueryClient = Pick<WebQueryClient, 'execute' | 'executePost'> & { raw?: FlowQueryClient };

/** `tail`: nothing of the execution waits on the call stack behind this node - no sibling branch, no loop iteration. */
type VisitNode = (node: FlowNode, flowDef: FlowDefinition, tail: boolean) => Promise<void>;

interface FlowInfo {
  id: number;
  name: string;
  serverConfigId: number;
  virtualServerId: number;
  flowData: FlowDefinition;
  /** "Missing variables are errors" (#701). */
  strictVariables?: boolean;
}

/** An execution started again by hand (#701): the one it repeats and who started it. */
export interface Rerun {
  of: number;
  by: string;
}

/** An execution the previous process left waiting in a Delay, as stored. */
export interface WaitingExecution {
  id: number;
  triggeredBy: string;
  triggerData: string | null;
  resumeNodeId: string | null;
  resumeAt: Date | null;
  state: string | null;
  startedAt: Date;
  triggerNodeId?: string | null;
}

/** Not a failure of the action it comes up in: no error output takes it, no loop over clients goes on after it. */
class RunStop extends Error {}

/** Ends an execution whose row already has its final status (cancelled, interrupted). */
class ExecutionEnded extends RunStop {}

/** Ends a subflow at its Call node's time limit; the Call node takes it like any failure of the subflow. */
class SubflowTimeLimit extends RunStop {
  constructor() { super('Time limit of the subflow call reached'); }
}

/** Waits ms, or until the signal is aborted. */
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', done);
});

/** For a loop that carries on after one client or channel failed: not when the run itself has to stop. */
function rethrowStop(err: unknown): void {
  if (err instanceof RunStop || err instanceof FlowTestReadLimit) throw err;
}

/** Thrown by a subflow's Exit node: ends the subflow's walk, caught by the Call node that started it (#41). */
class SubflowExit {
  constructor(readonly exitId: string, readonly name: string, readonly values: Record<string, string>) { }
}

/** The node budget of one execution is used up - never an error output's business, the execution ends. */
class NodeVisitLimit extends Error {}

/** An action had nothing to act on, e.g. its music bot is gone: a warning in the log, and the flow goes on. */
class NothingDone extends Error {}

/** Logged once an action is through; without it, an execution that was cut off does not say whether TeamSpeak got the command. */
const ACTION_DONE = 'Action done: ';

/**
 * Marks every execution still 'running' as 'interrupted', naming the node it was at
 * (its newest log row with a node - every node logs when it starts, an action also when it is done). Only for moments when
 * no execution can go on: at startup before the engine runs, and at shutdown. A 'waiting'
 * one is left alone: it goes on after the restart (see FlowRunner.resume).
 */
export async function markExecutionsInterrupted(prisma: PrismaClient, reason: string, pool: ConnectionPool): Promise<number> {
  const rows = await prisma.botExecution.findMany({
    where: { status: 'running' },
    select: {
      id: true, createdChannels: true, flow: { select: { serverConfigId: true, virtualServerId: true } },
      logs: { where: { nodeId: { not: null } }, orderBy: { id: 'desc' }, take: 1, select: { nodeId: true, nodeName: true, message: true } },
    },
  });
  const endedAt = new Date();
  for (const { id, createdChannels, flow, logs: [last] } of rows) {
    const error = last ? `${reason} (last node ${last.message.startsWith(ACTION_DONE) ? 'finished' : 'started'}: '${last.nodeName || last.nodeId}')` : reason;
    // updateMany with the status in the filter: one that finished meanwhile keeps its own status.
    await prisma.botExecution.updateMany({ where: { id, status: 'running' }, data: { status: 'interrupted', endedAt, error } });
    if (createdChannels) await leaveCreatedChannelAfterCut(pool, flow.serverConfigId, flow.virtualServerId, createdChannels);
  }
  if (rows.length) console.log(`[BotEngine] ${rows.length} execution(s) marked interrupted: ${reason}`);
  return rows.length;
}

/**
 * The query client of a cut-off execution can still sit in the channel it created last, and a
 * temporary channel is never deleted while it does: moves it back to where it came from, like
 * FlowRunner.leaveCreatedChannels would have at the end of the execution.
 */
async function leaveCreatedChannelAfterCut(pool: ConnectionPool, configId: number, sid: number, createdChannels: string): Promise<void> {
  try {
    const last = (JSON.parse(createdChannels) as { cid: string; home: string; clid: string }[]).pop();
    if (!last) return;
    const client = pool.getBotClient(configId);
    // Only if that client is still there (gone: nothing to do), as a clid is handed out again once its client is gone.
    const info = (await client.execute(sid, 'clientinfo', { clid: last.clid }).catch(() => null))?.[0];
    if (String(info?.cid) !== last.cid) return;
    await client.executePost(sid, 'clientmove', { clid: last.clid, cid: last.home });
    console.log(`[BotEngine] Moved query client ${last.clid} out of channel ${last.cid}, created by a cut-off execution`);
  } catch (err: any) {
    console.warn(`[BotEngine] Could not move the query client out of a channel a cut-off execution created: ${err.message}`);
  }
}

/**
 * The body of an HTTP Request or Webhook node as the JSON it is sent as. A body that is no JSON fails
 * without quoting it: JSON.parse names a cut-off piece of the text, which can be part of a secret that masking cannot find.
 */
function parseRequestBody(body: string | undefined): unknown {
  if (!body) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('The request body is not valid JSON (placeholders are filled in first, so a text value needs its quotes)');
  }
}

export class FlowRunner {
  private voiceBotManager: VoiceBotManager | null = null;
  private rankSystem: RankSystemService | null = null;
  /** Executions busy with a node right now - running and not waiting in a Delay. Shutdown waits for these. */
  private working = 0;
  /** Set at shutdown: no execution starts another node. */
  private stopping = false;
  /** Rate Limit nodes' counters, per flow, node and key. */
  private readonly rateLimiter = new RateLimiter();
  /** Debounce nodes' waiting runs, per flow, node and key. */
  private readonly debouncer = new Debouncer();
  /** The executions in memory: running, or waiting in a Delay, Debounce or retry. One that waits for an approval is only in the database. */
  private readonly runs = new Set<RunHandle>();
  /** Longest total runtime of one execution: no node, TeamSpeak command or wait goes past it, a request is aborted there; 0 = no limit. */
  maxRuntimeMs = 0;
  /** The SSRF rules of HTTP Request and Webhook nodes (checked address, guarded agents); a unit test points them at its own local listener. */
  ssrf = { validateUrl, axiosOptions: ssrfSafeAxiosOptions };

  constructor(
    private prisma: PrismaClient,
    private connectionPool: ConnectionPool,
    private wss: WebSocketServer,
    /** The flow as it is loaded now - asked when a Delay ends. Undefined also for a moment while it is loaded again after a save. */
    private getFlow: (flowId: number) => FlowInfo | undefined = () => undefined,
  ) { }

  setVoiceBotManager(manager: VoiceBotManager): void {
    this.voiceBotManager = manager;
  }

  setRankSystem(ranks: RankSystemService): void {
    this.rankSystem = ranks;
  }

  async execute(
    flow: FlowInfo,
    triggerNodeId: string,
    triggerType: string,
    eventData: Record<string, string>,
    timezone?: string,
    rerun?: Rerun,
    /** Called once the execution's row is written: from then on it cannot get lost any more. */
    stored?: () => void,
  ): Promise<void> {
    await this.track(flow, undefined, (run) => this.run(run, flow, triggerNodeId, triggerType, eventData, timezone, rerun, stored));
  }

  /** Runs an execution's work: busy (`working`) and open to a cancel (`runs`) from before its row changes until it ends. */
  private async track(flow: FlowInfo, executionId: number | undefined, work: (run: RunHandle) => Promise<void>): Promise<void> {
    const run: RunHandle = { flowId: flow.id, flowName: flow.name, executionId, abort: new AbortController() };
    this.runs.add(run);
    this.working++;
    try {
      await work(run);
    } finally {
      this.working--;
      this.runs.delete(run);
    }
  }

  /**
   * Cancels an execution (#701): its row at once, and nothing new starts - no node, no TeamSpeak command. A request it waits
   * for is aborted, a wait cut short, an approval it waits for lapses. A TeamSpeak command already sent is not taken back.
   * False when it had already ended. `at` is the node it was at, for a caller that has aborted it already.
   */
  async cancel(executionId: number, reason: string, by = 'System', at?: FlowNode): Promise<boolean> {
    const row = await this.prisma.botExecution.findUnique({
      where: { id: executionId }, select: { flowId: true, resumeNodeId: true, flow: { select: { serverConfigId: true, flowData: true } } },
    });
    if (!row) return false;
    // Two, when an approval was given while the run that asked for it is still telling people.
    const runs = [...this.runs].filter((r) => r.executionId === executionId);
    const node = at ?? runs.at(-1)?.node ?? normalizeFlowData(JSON.parse(row.flow.flowData)).nodes.find((n) => n.id === row.resumeNodeId);
    const error = node ? `${reason}, at node '${node.data.label || node.id}'` : reason;
    for (const run of runs) run.abort.abort(new ExecutionEnded(error));
    const now = new Date();
    const { count } = await this.prisma.botExecution.updateMany({
      where: { id: executionId, status: { in: OPEN_STATUSES } }, data: { status: 'cancelled', error, endedAt: now, state: null },
    });
    if (count === 0) return false;
    await this.prisma.flowApproval.updateMany({ where: { executionId, status: 'pending' }, data: { status: 'cancelled', decidedAt: now, decidedBy: by } });
    await this.prisma.botExecutionLog.create({
      data: {
        executionId, serverConfigId: row.flow.serverConfigId, flowId: row.flowId,
        nodeId: node?.id ?? null, nodeName: node?.data.label ?? null, level: 'warn', message: error,
      },
    }).catch(() => { /* its flow was deleted meanwhile */ });
    return true;
  }

  /** Cancels every execution of a flow that was switched off or deleted. Not for one that is only loaded again after a save. */
  async cancelFlow(flowId: number, reason = FLOW_SWITCHED_OFF): Promise<void> {
    // Those in memory first: one whose row is still being written ends itself, see run().
    const live = [...this.runs].filter((run) => run.flowId === flowId);
    for (const run of live) run.abort.abort(new ExecutionEnded(reason));
    const open = await this.prisma.botExecution.findMany({ where: { flowId, status: { in: OPEN_STATUSES } }, select: { id: true } });
    for (const { id } of open) await this.cancel(id, reason, 'System', live.filter((run) => run.executionId === id).at(-1)?.node);
  }

  /** The context of an execution of this flow; the trigger node is unknown for one started before it was stored. */
  private contextFor(
    run: RunHandle, flow: FlowInfo, executionId: number, triggerNodeId: string | null | undefined, triggerType: string,
    eventData: Record<string, string>, timezone?: string, trace?: FlowTestTrace,
  ): ExecutionContext {
    const ctx = new ExecutionContext(this.prisma, flow.id, executionId, flow.serverConfigId, flow.virtualServerId, triggerType, eventData, timezone, trace);
    ctx.run = run;
    ctx.strict = !!flow.strictVariables;
    const trigger = flow.flowData.nodes.find((n) => n.id === triggerNodeId)?.data as TriggerNodeData | undefined;
    ctx.hasEventField = (name) => triggerHasField(trigger, name);
    return ctx;
  }

  /**
   * At shutdown, once no new trigger can arrive: gives the executions busy with a node up to
   * graceMs to finish (one waiting in a Delay doesn't hold this up), then lets no execution
   * start another node and marks the ones still running interrupted.
   */
  async shutdown(graceMs: number): Promise<void> {
    const until = Date.now() + graceMs;
    while (this.working > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    this.stopping = true;
    await markExecutionsInterrupted(this.prisma, 'Interrupted by a backend shutdown', this.connectionPool);
  }

  /**
   * Goes on with an execution the previous process left waiting in a Delay: waits out what is
   * left of it, then continues after that Delay as the execution would have. Too late (the
   * backend was down well past the end of the Delay), it is interrupted instead.
   */
  async resume(flow: FlowInfo, row: WaitingExecution): Promise<void> {
    await this.track(flow, row.id, async (run) => {
      const late = Date.now() - (row.resumeAt?.getTime() ?? 0);
      let state: any;
      try { state = JSON.parse(row.state!); } catch { /* handled below */ }
      if (late > MAX_RESUME_LATE_MS || !state || !row.resumeNodeId) {
        const error = state ? `Interrupted: the backend was not running when its Delay ended, ${Math.round(late / 60_000)} min ago` : 'Interrupted: its saved state could not be read';
        await this.prisma.botExecution.updateMany({ where: { id: row.id, status: 'waiting' }, data: { status: 'interrupted', endedAt: new Date(), error, state: null } });
        return;
      }
      const ctx = this.contextFor(run, flow, row.id, row.triggerNodeId, row.triggeredBy, JSON.parse(row.triggerData || '{}'), state.timezone);
      run.node = flow.flowData.nodes.find((n) => n.id === row.resumeNodeId);
      ctx.restoreState(state);
      ctx.startedAt = row.startedAt.getTime();
      await this.log(ctx, null, 'info', `Resuming after a backend restart: the Delay ${late > 0 ? `ended ${Math.round(late / 1000)} s ago` : `ends in ${Math.round(-late / 1000)} s`}`);
      await this.drive(flow, ctx, (visit) => this.afterDelay(row.resumeNodeId!, Math.max(0, -late), true, ctx, flow.flowData, true, visit));
    });
  }

  private async run(
    run: RunHandle,
    flow: FlowInfo,
    triggerNodeId: string,
    triggerType: string,
    eventData: Record<string, string>,
    timezone?: string,
    rerun?: Rerun,
    stored?: () => void,
  ): Promise<void> {
    const execution = await this.prisma.botExecution.create({
      data: {
        flowId: flow.id,
        triggeredBy: triggerType,
        triggerData: JSON.stringify(eventData),
        status: 'running',
        triggerNodeId,
        rerunOf: rerun?.of,
      },
    });
    stored?.();
    run.executionId = execution.id;
    // The flow was switched off while the row was being written, too early for cancelFlow to find it.
    if (run.abort.signal.aborted) return void (await this.cancel(execution.id, run.abort.signal.reason.message));

    const ctx = this.contextFor(run, flow, execution.id, triggerNodeId, triggerType, eventData, timezone);
    ctx.startedAt = execution.startedAt.getTime();

    this.broadcast('bot:execution:start', {
      flowId: flow.id,
      executionId: execution.id,
      triggeredBy: triggerType,
    }, flow.serverConfigId, flow.virtualServerId);

    await this.drive(flow, ctx, async (visit) => {
      const triggerNode = flow.flowData.nodes.find(n => n.id === triggerNodeId);

      if (!triggerNode) {
        throw new Error(`Trigger node ${triggerNodeId} not found in flow ${flow.id}`);
      }

      await this.log(ctx, triggerNode, 'info', rerun
        ? `Flow '${flow.name}' started again by ${rerun.by} with the trigger data of execution #${rerun.of} (${triggerType})`
        : `Flow '${flow.name}' triggered by ${triggerType}`);
      await visit(triggerNode, flow.flowData, true);
    });
  }

  /** Runs an execution from `start` until it ends, and records how it ended - for a new one and for one a restart left waiting. */
  private async drive(flow: FlowInfo, ctx: ExecutionContext, start: (visit: VisitNode) => Promise<void>): Promise<void> {
    const startTime = Date.now();
    // Written only while the execution is still open: one cancelled during its last node keeps that status.
    const finish = (data: { status: string; error?: string }) => this.prisma.botExecution.updateMany({
      where: { id: ctx.executionId, status: { in: ['running', 'waiting'] } }, data: { ...data, endedAt: new Date() },
    });

    try {
      const client = this.gatedClient(ctx);
      try {
        await start(this.visitor(ctx, client));
      } finally {
        await this.leaveCreatedChannels(ctx, client);
      }

      if ((await finish({ status: 'completed' })).count === 0) return;

      this.broadcast('bot:execution:complete', {
        flowId: flow.id,
        executionId: ctx.executionId,
        duration: Date.now() - startTime,
      }, flow.serverConfigId, flow.virtualServerId);
    } catch (err: any) {
      // Stopped by the shutdown, or failing while it closes things down: shutdown() marks the row
      // interrupted (or leaves it waiting). Ended early: the row has its status already.
      if (this.stopping || err instanceof ExecutionEnded || ctx.run.abort.signal.aborted) return;
      await this.log(ctx, null, 'error', `Flow execution failed: ${err.message}`);

      if ((await finish({ status: 'failed', error: err.message })).count === 0) return;

      this.broadcast('bot:execution:failed', {
        flowId: flow.id,
        executionId: ctx.executionId,
        error: err.message,
      }, flow.serverConfigId, flow.virtualServerId);
    }
  }

  private visitor(ctx: ExecutionContext, client: FlowQueryClient): VisitNode {
    const visitNode: VisitNode = async (node, flowDef, tail) => {
      await this.checkGoing(ctx);
      ctx.nodeVisits++;
      if (ctx.nodeVisits > MAX_NODE_VISITS) {
        throw new NodeVisitLimit(`Max node visits (${MAX_NODE_VISITS}) exceeded — possible infinite loop`);
      }
      ctx.run.node = node;
      await this.processNode(node, flowDef, ctx, client, visitNode, tail);
    };
    return visitNode;
  }

  /** Throws when the execution may not go on: shutdown, cancelled, out of time. Asked before every node and TeamSpeak command and after every wait. */
  private async checkGoing(ctx: ExecutionContext): Promise<void> {
    if (this.stopping) throw new ExecutionEnded('The backend is shutting down');
    ctx.run.abort.signal.throwIfAborted();
    if (ctx.deadline !== undefined && Date.now() >= ctx.deadline) throw new SubflowTimeLimit();
    await this.checkRuntime(ctx);
  }

  /** How long the execution may still run (in a subflow also: its call), in ms; Infinity without a limit. */
  private timeLeft(ctx: ExecutionContext): number {
    const now = Date.now();
    const total = this.maxRuntimeMs > 0 ? ctx.startedAt + ctx.pausedMs + this.maxRuntimeMs - now : Infinity;
    return Math.max(0, Math.min(total, ctx.deadline !== undefined ? ctx.deadline - now : Infinity));
  }

  /** Aborts an outgoing request when the execution is cancelled and when its time is up, whatever its own timeout says. */
  private async requestSignal(ctx: ExecutionContext): Promise<AbortSignal> {
    await this.checkGoing(ctx); // looking up the host may have taken a while
    const left = this.timeLeft(ctx);
    const { signal } = ctx.run.abort;
    return left === Infinity ? signal : AbortSignal.any([signal, AbortSignal.timeout(left + LIMIT_SLACK_MS)]);
  }

  /** Waits ms without counting as busy. Throws as soon as the execution is cancelled or its time is up. */
  private async pause(ctx: ExecutionContext, ms: number): Promise<void> {
    const until = Date.now() + ms;
    // In a loop: an admin may raise the limit during the wait, and then it waits on.
    do {
      this.working--;
      await sleep(Math.min(Math.max(0, until - Date.now()), this.timeLeft(ctx) + LIMIT_SLACK_MS), ctx.run.abort.signal);
      this.working++;
      await this.checkGoing(ctx);
    } while (Date.now() < until);
  }

  /**
   * The query client the nodes of an execution work with: it sends nothing once the execution may not go on, and on a repeated
   * attempt takes TeamSpeak's "done already" as success. The pool is asked per command, not when the flow starts: a flow made
   * of voice, log, delay and variable nodes needs no WebQuery connection and has to run on a server connection that has none,
   * and a flow that waits a while picks up an API key edited meanwhile.
   */
  private gatedClient(ctx: ExecutionContext): FlowQueryClient {
    const pool = this.connectionPool;
    const raw: FlowQueryClient = {
      execute: (...args) => pool.getBotClient(ctx.configId).execute(...args),
      executePost: (...args) => pool.getBotClient(ctx.configId).executePost(...args),
    };
    const gated = (send: WebQueryClient['executePost']): WebQueryClient['executePost'] => async (...args) => {
      await this.checkGoing(ctx);
      try {
        return await send(...args);
      } catch (err) {
        if (ctx.attempt === 1 || !isAlreadyDone(args[1], args[2], err)) throw err;
        await this.log(ctx, ctx.run.node ?? null, 'info', `Attempt ${ctx.attempt}: ${args[1]} is done already (${err.message}). Counted as success: an earlier attempt can have got through without its answer`);
        return [];
      }
    };
    return { execute: gated(raw.execute), executePost: gated(raw.executePost), raw };
  }

  /**
   * Runs the flow on sample event data without changing anything, and reports what it did and
   * would have done (see FlowTestTrace). Read-only queries really go to the server (at most
   * FLOW_TEST_MAX_READS); writes, HTTP requests and voice actions are only described; variables
   * are read from the database but written into the trace. No execution row, no log rows, no
   * broadcast, no concurrency slot, no channel lock.
   */
  async test(
    flow: FlowInfo, triggerNodeId: string, triggerType: string, eventData: Record<string, string>,
    timezone?: string, forceBranches: ReadonlyMap<string, boolean | string> = new Map(),
  ): Promise<FlowTestReport> {
    const trace = new FlowTestTrace(forceBranches);
    const ctx = this.contextFor({ flowId: flow.id, flowName: flow.name, abort: new AbortController() }, flow, 0, triggerNodeId, triggerType, eventData, timezone, trace);
    const report: FlowTestReport = { status: 'completed', triggerNodeId, triggerType, eventData, steps: trace.steps, variables: [], temp: [], reads: 0 };
    try {
      const triggerNode = flow.flowData.nodes.find((n) => n.id === triggerNodeId);
      if (!triggerNode) throw new Error(`Trigger node ${triggerNodeId} not found`);
      await this.visitor(ctx, this.testClient(flow.serverConfigId, trace))(triggerNode, flow.flowData, true);
    } catch (err: any) {
      report.status = 'failed';
      report.error = err.message;
      if (err instanceof FlowTestReadLimit) report.errorCode = 'readLimit';
      else if (ctx.nodeVisits > MAX_NODE_VISITS) report.errorCode = 'nodeVisits';
    }
    return trace.fill(report, ctx.temps as Map<string, unknown>);
  }

  /** A flow test's stand-in for the WebQuery client: reads go to the server, writes are recorded and answered with nothing. */
  private testClient(configId: number, trace: FlowTestTrace): FlowQueryClient {
    const call = (post: boolean) => async (sid: number, command: string, params: Record<string, any> = {}) => {
      if (!isReadOnlyCommand(command.toLowerCase())) {
        trace.simulating = true;
        trace.effect({ kind: 'write', command, params: maskSecrets(params) as Record<string, unknown>, names: trace.namesFor(params) });
        return command.toLowerCase() === 'channelcreate' ? [{ cid: FLOW_TEST_SIMULATED_ID }] : [];
      }
      if (++trace.reads > FLOW_TEST_MAX_READS) throw new FlowTestReadLimit(`More than ${FLOW_TEST_MAX_READS} read queries in one test`);
      const client = this.connectionPool.getBotClient(configId);
      const rows = await (post ? client.executePost(sid, command, params) : client.execute(sid, command, params));
      trace.learnNames(rows);
      trace.effect({ kind: 'read', command, params: maskSecrets(params) as Record<string, unknown>, rows: Array.isArray(rows) ? rows.length : 1 });
      return rows;
    };
    return { execute: call(false), executePost: call(true) };
  }

  /**
   * Waits out a Delay, then goes on with the nodes after it - unless its Delay node is gone from the
   * flow meanwhile (interrupted). With nothing
   * waiting behind the Delay (tail), the rest comes from the flow as it is now, edits included;
   * otherwise from the graph the execution started with, which its pending branches belong to.
   */
  private async afterDelay(
    nodeId: string, ms: number, waiting: boolean, ctx: ExecutionContext,
    flowDef: FlowDefinition, tail: boolean, visitNode: VisitNode,
  ): Promise<void> {
    // A 'waiting' row stays so through a shutdown and goes on after the next start.
    await this.pause(ctx, ms);

    // Switched off, the execution would be cancelled by now; a flow being loaded again right now goes on with the graph it started with.
    const current = this.getFlow(ctx.rootFlowId);
    // Inside a subflow the Delay belongs to the subflow's graph, read fresh for each call.
    if (ctx.depth === 0 && current && !current.flowData.nodes.some((n) => n.id === nodeId)) {
      return this.endEarly(ctx, 'interrupted', 'Interrupted: the flow was changed while this execution waited, and its Delay node is gone');
    }
    // Written before the next node runs: a crash from here on interrupts the execution, it never repeats an action.
    if (waiting) await this.moveRow(ctx, 'waiting', { status: 'running', state: null });

    const def = tail && current ? current.flowData : flowDef;
    await this.visitEdges(this.getOutgoingEdges(nodeId, def), def, tail, visitNode);
  }

  /** Writes the execution's row while it still has this status; one that was cancelled meanwhile goes no further. */
  private async moveRow(ctx: ExecutionContext, from: string, data: { status: string; state: string | null; resumeNodeId?: string; resumeAt?: Date }): Promise<void> {
    const { count } = await this.prisma.botExecution.updateMany({ where: { id: ctx.executionId, status: from }, data });
    if (count === 0) throw new ExecutionEnded('The execution has ended meanwhile');
  }

  /**
   * Parks the execution at an Approval node: stores its state, records what is asked, tells the
   * chosen server groups, and ends this walk. BotEngine.decideApproval goes on with it later.
   */
  private async requestApproval(node: FlowNode, data: ApprovalNodeData, flowDef: FlowDefinition, ctx: ExecutionContext, client: FlowQueryClient): Promise<never> {
    const expiresAt = new Date(Date.now() + data.timeoutMinutes * 60_000);
    const context: FlowApprovalContext = {
      text: (await ctx.resolveTemplate(data.text || '')).slice(0, APPROVAL_FIELD_MAX),
      eventData: ctx.eventData,
      actions: await this.approvalActions(node.id, flowDef, ctx),
    };
    const approval = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.botExecution.updateMany({
        where: { id: ctx.executionId, status: 'running' },
        data: { status: 'awaiting_approval', resumeNodeId: node.id, resumeAt: expiresAt, state: ctx.saveState() },
      });
      if (count === 0) throw new ExecutionEnded('Cancelled before the approval was asked for');
      return tx.flowApproval.create({
        data: {
          flowId: ctx.rootFlowId, executionId: ctx.executionId, nodeId: node.id, flowName: ctx.run.flowName,
          triggeredBy: ctx.triggerType, context: JSON.stringify(context), approverRoles: data.approverRoles.trim(), expiresAt,
        },
      });
    });
    await this.log(ctx, node, 'info', `Waiting for approval #${approval.id} (expires ${expiresAt.toISOString()})`);
    if (data.notifyGroupIds.trim()) {
      const text = `Approval #${approval.id} waiting: ${approval.flowName}${context.text ? ` - ${context.text}` : ''}`;
      try {
        // The run is parked already, so its own time limit does not hold this up.
        const told = await this.notifyGroups(ctx, client.raw ?? client, data.notifyGroupIds, data.notifyMode, text);
        await this.log(ctx, node, 'info', `Approval #${approval.id}: told ${told} online client(s) by ${data.notifyMode === 'poke' ? 'poke' : 'private message'}`);
      } catch (err: any) {
        rethrowStop(err);
        await this.log(ctx, node, 'warn', `Approval #${approval.id}: could not tell the server groups: ${err.message}`);
      }
    }
    throw new ExecutionEnded('Waiting for approval');
  }

  /** The actions directly behind an Approval node's 'approved' output, their settings filled in for this execution. */
  private async approvalActions(nodeId: string, flowDef: FlowDefinition, ctx: ExecutionContext): Promise<FlowApprovalContext['actions']> {
    const out: FlowApprovalContext['actions'] = [];
    // Only shown here: a variable that is missing ends the run at the action itself, if it gets that far.
    const strict = ctx.strict;
    ctx.strict = false;
    for (const edge of this.getOutgoingEdges(nodeId, flowDef, 'approved')) {
      const target = this.findNode(edge.target, flowDef);
      if (target?.type !== 'action') continue;
      const { label, actionType, nodeType: _n, testResponse: _t, retryAttempts: _r, ...rest } = target.data as any;
      const fields: Record<string, string> = {};
      for (const [key, value] of Object.entries(rest)) {
        if (typeof value === 'string') { if (value) fields[key] = (await ctx.resolveTemplate(value)).slice(0, APPROVAL_FIELD_MAX); }
        else if (typeof value === 'number' || typeof value === 'boolean') fields[key] = String(value);
      }
      out.push({ label: String(label ?? ''), actionType: String(actionType ?? ''), fields });
    }
    ctx.strict = strict;
    return out;
  }

  /** Sends text to every online voice client in these server groups (comma list), each once; returns how many. */
  private async notifyGroups(ctx: ExecutionContext, client: FlowQueryClient, groupIds: string, mode: 'message' | 'poke', text: string): Promise<number> {
    const cldbids = new Set<string>();
    for (const sgid of groupIds.split(',').map((s) => s.trim()).filter(Boolean)) {
      const rows = await client.executePost(ctx.sid, 'servergroupclientlist', { sgid });
      for (const r of Array.isArray(rows) ? rows : []) cldbids.add(String(r.cldbid));
    }
    if (cldbids.size === 0) return 0;
    const online = await client.executePost(ctx.sid, 'clientlist', {});
    let told = 0;
    const refused: string[] = [];
    for (const cl of Array.isArray(online) ? online : []) {
      if (String(cl.client_type) !== '0' || !cldbids.has(String(cl.client_database_id))) continue;
      ctx.run.abort.signal.throwIfAborted();
      try {
        if (mode === 'poke') await client.executePost(ctx.sid, 'clientpoke', { clid: cl.clid, msg: text.slice(0, POKE_MAX) });
        else await client.executePost(ctx.sid, 'sendtextmessage', { targetmode: 1, target: cl.clid, msg: text });
        told++;
      } catch (err: any) {
        rethrowStop(err); // one unreachable client does not stop the others
        refused.push(`"${cl.client_nickname}": ${err.message}`);
      }
    }
    await this.warnRefused(ctx, 'Approval: could not tell', refused);
    return told;
  }

  /**
   * Goes on with an execution parked at an Approval node, on the output the decision names. The
   * caller (BotEngine.decideApproval) has already marked the approval decided, only once.
   * waitedMs is how long it waited, not counted against the time limit.
   */
  async continueAfterApproval(flow: FlowInfo, row: WaitingExecution, outcome: ApprovalOutcome, decidedBy: string, waitedMs: number): Promise<void> {
    await this.track(flow, row.id, async (run) => {
      let state: any;
      try { state = JSON.parse(row.state!); } catch { /* handled below */ }
      const nodeId = row.resumeNodeId;
      const gone = !state || !nodeId ? 'Interrupted: its saved state could not be read'
        : !flow.flowData.nodes.some((n) => n.id === nodeId) ? 'Interrupted: the flow was changed while this execution waited, and its Approval node is gone' : null;
      if (gone) {
        await this.prisma.botExecution.updateMany({ where: { id: row.id, status: 'awaiting_approval' }, data: { status: 'interrupted', endedAt: new Date(), error: gone, state: null } });
        return;
      }
      // Written before the next node runs: a crash from here on interrupts the execution, it never repeats an action.
      const claimed = await this.prisma.botExecution.updateMany({ where: { id: row.id, status: 'awaiting_approval' }, data: { status: 'running', state: null } });
      if (claimed.count === 0) return;
      const ctx = this.contextFor(run, flow, row.id, row.triggerNodeId, row.triggeredBy, JSON.parse(row.triggerData || '{}'), state.timezone);
      run.node = flow.flowData.nodes.find((n) => n.id === nodeId);
      ctx.restoreState(state);
      ctx.pausedMs += Math.max(0, waitedMs);
      ctx.startedAt = row.startedAt.getTime();
      await this.log(ctx, null, 'info', `Approval ${outcome}${outcome === 'expired' ? '' : ` by ${decidedBy}`}, going on at '${outcome}'`);
      await this.drive(flow, ctx, (visit) => this.visitEdges(this.getOutgoingEdges(nodeId!, flow.flowData, outcome), flow.flowData, true, visit));
    });
  }

  /** Ends the execution as failed once it has run longer than maxRuntimeMs in total (never in a flow test). */
  private async checkRuntime(ctx: ExecutionContext): Promise<void> {
    // Time spent waiting for an approval does not count (#49 decision 8).
    if (ctx.trace || !runtimeExceeded(ctx.startedAt + ctx.pausedMs, Date.now(), this.maxRuntimeMs)) return;
    const error = `Time limit: the execution ran longer than ${this.maxRuntimeMs / 60_000} min in total (limit set under Bot Flows → Executions)`;
    await this.endEarly(ctx, 'failed', error);
  }

  private async endEarly(ctx: ExecutionContext, status: 'interrupted' | 'failed' | 'completed', error: string): Promise<never> {
    const { count } = await this.prisma.botExecution.updateMany({
      where: { id: ctx.executionId, status: { in: ['running', 'waiting'] } },
      data: { status, error, endedAt: new Date(), state: null },
    });
    // Cancelled just before, or gone with its deleted flow: that stands.
    if (count === 0) throw new ExecutionEnded(error);
    if (status === 'failed') this.broadcast('bot:execution:failed', { flowId: ctx.rootFlowId, executionId: ctx.executionId, error }, ctx.configId, ctx.sid);
    await this.log(ctx, null, status === 'completed' ? 'info' : 'warn', error);
    throw new ExecutionEnded(error);
  }

  /** Visits the targets of these edges in order; only the last one inherits the parent's tail position. */
  private async visitEdges(edges: FlowEdge[], flowDef: FlowDefinition, tail: boolean, visitNode: VisitNode): Promise<void> {
    for (let i = 0; i < edges.length; i++) {
      const target = this.findNode(edges[i].target, flowDef);
      if (target) await visitNode(target, flowDef, tail && i === edges.length - 1);
    }
  }

  private async processNode(
    node: FlowNode,
    flowDef: FlowDefinition,
    ctx: ExecutionContext,
    client: FlowQueryClient,
    visitNode: VisitNode,
    tail: boolean,
  ): Promise<void> {
    const step = ctx.trace?.begin(node, ctx.depth ? { subflow: ctx.subflowName ?? '', depth: ctx.depth } : undefined);
    if (!step) await this.log(ctx, node, 'debug', `Processing node '${node.data.label}' (type=${node.type})`);

    switch (node.type) {
      case 'trigger': {
        await this.visitEdges(this.getOutgoingEdges(node.id, flowDef), flowDef, tail, visitNode);
        break;
      }

      case 'condition': {
        const condData = node.data as ConditionNodeData;
        // condData.expression is expr-eval syntax (event.x, var.x, ...) evaluated
        // against a safe scope object built from real data -- it must NOT go
        // through resolveTemplate first. That does raw string substitution, so
        // if the expression used {{...}} braces around a reference (undocumented,
        // but the same syntax every other field in this UI uses), live event
        // data -- e.g. a chat message from any TeamSpeak user -- would get
        // spliced into the expression text and interpreted as expr-eval syntax
        // instead of staying a plain value, letting a regular user manipulate
        // the condition's outcome.
        const evaluated = await ctx.evaluateCondition(condData.expression);
        await this.log(ctx, node, 'info', `Condition '${condData.expression}' → ${evaluated}`);
        // A test can force a branch (still evaluated above, so an expression error is shown either way).
        const f = forcedBranch(ctx, node.id);
        const forced = typeof f === 'boolean' ? f : undefined;
        const result = forced ?? evaluated;
        if (step && forced !== undefined) step.forced = true;

        const handle = result ? 'true' : 'false';
        if (step) step.branch = handle;
        await this.visitEdges(this.getOutgoingEdges(node.id, flowDef, handle), flowDef, tail, visitNode);
        break;
      }

      case 'switch': {
        const cases = (node.data as SwitchNodeData).cases ?? [];
        // Same evaluation as a Condition (no template splicing); a broken expression counts as false.
        let evaluated = 'else';
        for (let i = 0; i < cases.length; i++) {
          if (await ctx.evaluateCondition(cases[i])) { evaluated = `case_${i + 1}`; break; }
        }
        await this.log(ctx, node, 'info', `Switch → ${evaluated === 'else' ? 'no case true, else' : evaluated.replace('_', ' ')}`);
        const forced = forcedBranch(ctx, node.id);
        // A test can force an output the node has (still evaluated above, so expression errors show either way).
        const usable = typeof forced === 'string' && (forced === 'else' || Number(forced.slice(5)) <= cases.length) ? forced : undefined;
        const handle = usable ?? evaluated;
        if (step) { step.branch = handle; if (usable) step.forced = true; }
        await this.visitEdges(this.getOutgoingEdges(node.id, flowDef, handle), flowDef, tail, visitNode);
        break;
      }

      case 'rateLimit': {
        const rl = node.data as RateLimitNodeData;
        const limit = Math.min(Math.max(1, Math.floor(rl.limit) || 1), RATE_LIMIT_MAX);
        const windowSeconds = Math.min(Math.max(1, Math.floor(rl.windowSeconds) || 60), RATE_LIMIT_MAX_WINDOW_SECONDS);
        const key = (await ctx.resolveTemplate(rl.key || '')).trim();
        // A test answers from the real counters but adds nothing to them.
        const { allowed, count } = this.rateLimiter.check(`${ctx.flowId}:${node.id}:${key}`, limit, windowSeconds * 1000, Date.now(), !ctx.trace);
        const f = forcedBranch(ctx, node.id);
        const forced = typeof f === 'boolean' ? f : undefined;
        const result = forced ?? allowed;
        if (step && forced !== undefined) step.forced = true;
        await this.log(ctx, node, 'info', `Rate limit${key ? ` for "${key}"` : ''}: ${count} of ${limit} in ${windowSeconds} s → ${allowed ? 'within the limit' : 'over the limit'}`);
        const handle = result ? 'true' : 'false';
        if (step) step.branch = handle;
        await this.visitEdges(this.getOutgoingEdges(node.id, flowDef, handle), flowDef, tail, visitNode);
        break;
      }

      case 'debounce': {
        const d = node.data as DebounceNodeData;
        const waitSeconds = Math.min(Math.max(1, Math.floor(d.waitSeconds) || 10), DEBOUNCE_MAX_SECONDS);
        const key = (await ctx.resolveTemplate(d.key || '')).trim();
        if (ctx.trace) {
          // A test does not wait; it goes on as the only run of its burst.
          ctx.trace.effect({ kind: 'note', code: 'debounceNotWaited' });
          ctx.setTemp('debounceCount', 1);
          await this.visitEdges(this.getOutgoingEdges(node.id, flowDef), flowDef, tail, visitNode);
          break;
        }
        await this.log(ctx, node, 'info', `Debounce${key ? ` for "${key}"` : ''}: waiting for ${waitSeconds} s of quiet`);
        this.working--;
        const r = await this.debouncer.wait(`${ctx.flowId}:${node.id}:${key}`, waitSeconds * 1000, ctx.run.abort.signal);
        this.working++;
        if (r.outcome === 'merged') await this.endEarly(ctx, 'completed', 'Merged: a later run with the same Debounce key arrived while this one waited, and goes on instead');
        await this.checkGoing(ctx);
        if (r.outcome === 'full') await this.log(ctx, node, 'warn', `Debounce: ${DEBOUNCE_MAX_KEYS} keys are already waiting, this run goes on without waiting`);
        else await this.log(ctx, node, 'info', `Debounce: ${waitSeconds} s quiet, going on as the last of ${r.count} run(s)`);
        ctx.setTemp('debounceCount', r.count);
        await this.visitEdges(this.getOutgoingEdges(node.id, flowDef), flowDef, tail, visitNode);
        break;
      }

      case 'action': {
        try {
          await this.executeWithRetry(node, ctx, client);
        } catch (err: any) {
          // Only take the graceful path if an 'error' edge is actually
          // wired - an action node with none keeps the original, simpler
          // all-or-nothing behavior (throw aborts the whole execution),
          // so every flow built before this existed keeps working exactly
          // as it did.
          const errorEdges = this.getOutgoingEdges(node.id, flowDef, 'error');
          // An execution ended meanwhile (cancelled, time limit) is not an action failure, and a missing variable is one of the flow itself.
          if (errorEdges.length === 0 || err instanceof FlowTestReadLimit || err instanceof RunStop || err instanceof MissingVariableError) throw err;
          if (step) step.branch = 'error';

          ctx.setTemp('lastError', err.message);
          await this.log(ctx, node, 'warn', `Action '${(node.data as any).actionType}' failed, following its error branch: ${err.message}`);
          await this.visitEdges(errorEdges, flowDef, tail, visitNode);
          break;
        }
        await this.visitEdges(this.getOutgoingEdges(node.id, flowDef), flowDef, tail, visitNode);
        break;
      }

      case 'approval': {
        if (ctx.trace) {
          // A test asks nobody; it goes on as if the action had been approved.
          ctx.trace.effect({ kind: 'note', code: 'approvalSimulated' });
          if (step) step.branch = 'approved';
          await this.visitEdges(this.getOutgoingEdges(node.id, flowDef, 'approved'), flowDef, tail, visitNode);
          break;
        }
        // The execution leaves memory while it waits, so nothing else of it may wait on the call stack (#49 decision 7).
        if (!tail || ctx.depth > 0 || ctx.createdChannels.length > 0) throw new Error(APPROVAL_NOT_TAIL);
        await this.requestApproval(node, node.data as ApprovalNodeData, flowDef, ctx, client);
        break;
      }

      case 'delay': {
        const delayData = node.data as DelayNodeData;
        // Inside a subflow it waits no longer than the call's time limit, which ends it at the next node.
        const delayMs = Math.min(delayData.delayMs, MAX_DELAY_MS, ctx.deadline !== undefined ? Math.max(0, ctx.deadline - Date.now() + 1) : Infinity);
        if (ctx.trace) {
          // A test does not wait; it goes on as if the Delay had passed, on the graph it was given.
          ctx.trace.effect({ kind: 'delay', ms: delayMs });
          await this.visitEdges(this.getOutgoingEdges(node.id, flowDef), flowDef, tail, visitNode);
          break;
        }
        await this.log(ctx, node, 'info', `Delaying ${delayMs}ms`);
        // Only a Delay with nothing behind it on the call stack can go on after a restart (a pending
        // sibling branch or loop iteration would be lost), and none whose execution still sits in a
        // channel it created (its creation lock and the query client's place do not survive one).
        const resumable = tail && ctx.createdChannels.length === 0;
        if (resumable) {
          await this.moveRow(ctx, 'running', { status: 'waiting', resumeNodeId: node.id, resumeAt: new Date(Date.now() + delayMs), state: ctx.saveState() });
        }
        await this.afterDelay(node.id, delayMs, resumable, ctx, flowDef, tail, visitNode);
        break;
      }

      case 'variable': {
        const varData = node.data as VariableNodeData;
        const name = await ctx.resolveTemplate(varData.variableName);
        const scope = varData.scope === 'global' ? 'global' : 'flow';
        const shown = scope === 'global' ? `global.${name}` : name;

        if (varData.operation === 'get') {
          const current = await ctx.getVariable(name, scope);
          const storeAs = varData.storeAs || 'variableValue';
          ctx.setTemp(storeAs, current);
          await this.log(ctx, node, 'info', `Variable '${shown}' read into temp.${storeAs} = '${current}'`);
        } else {
          const value = await ctx.resolveTemplate(varData.value || '');
          const nodeType = varData.varType ? asVariableType(varData.varType) : undefined;
          try {
            switch (varData.operation) {
              case 'set': await ctx.setVariable(name, value, scope, nodeType); break;
              case 'increment': await ctx.incrementVariable(name, value, scope, nodeType); break;
              case 'append': await ctx.appendVariable(name, value, scope, nodeType); break;
            }
          } catch (err: any) {
            // A value that does not fit the type (#50): the error output when wired, like an action's; else the run fails with it.
            const errorEdges = this.getOutgoingEdges(node.id, flowDef, 'error');
            if (!(err instanceof VariableTypeError) || errorEdges.length === 0) throw err;
            if (step) step.branch = 'error';
            ctx.setTemp('lastError', err.message);
            await this.log(ctx, node, 'warn', `${err.message}; following the error branch`);
            await this.visitEdges(errorEdges, flowDef, tail, visitNode);
            break;
          }
          await this.log(ctx, node, 'info', `Variable '${shown}' ${varData.operation} = '${value}'`);
        }
        await this.visitEdges(this.getOutgoingEdges(node.id, flowDef), flowDef, tail, visitNode);
        break;
      }

      case 'log': {
        const logData = node.data as LogNodeData;
        const message = await ctx.resolveTemplate(logData.message);
        await this.log(ctx, node, logData.level, message);
        await this.visitEdges(this.getOutgoingEdges(node.id, flowDef), flowDef, tail, visitNode);
        break;
      }

      case 'subflowStart': {
        await this.visitEdges(this.getOutgoingEdges(node.id, flowDef), flowDef, tail, visitNode);
        break;
      }

      case 'subflowExit': {
        const exit = node.data as SubflowExitNodeData;
        const values: Record<string, string> = {};
        for (const v of exit.values ?? []) values[v.name] = await ctx.resolveTemplate(v.value);
        // Only a called subflow has somewhere to return to; a subflow tested on its own says where it ended.
        if (ctx.depth === 0) {
          if (ctx.trace) await this.log(ctx, node, 'info', `Ends at exit '${exit.name || node.data.label}'${Object.keys(values).length ? ` with ${JSON.stringify(values)}` : ''}`);
          break;
        }
        throw new SubflowExit(node.id, exit.name || node.data.label, values);
      }

      case 'subflowCall': {
        const call = node.data as SubflowCallNodeData;
        let exit: SubflowExit;
        try {
          exit = await this.callSubflow(call, ctx, client);
        } catch (err: any) {
          // Like an action: the error output when wired, else the run fails. Never for an execution that ended or is out of nodes.
          const errorEdges = this.getOutgoingEdges(node.id, flowDef, 'error');
          if (errorEdges.length === 0 || err instanceof RunStop || err instanceof FlowTestReadLimit || err instanceof NodeVisitLimit || err instanceof MissingVariableError) throw err;
          if (step) step.branch = 'error';
          ctx.setTemp('lastError', err.message);
          await this.log(ctx, node, 'warn', `Subflow call failed, following its error branch: ${err.message}`);
          await this.visitEdges(errorEdges, flowDef, tail, visitNode);
          break;
        }
        ctx.setTemp(call.storeAs || 'subflow', { ...exit.values, exit: exit.name });
        if (step) { step.branch = exit.exitId; step.exit = exit.name; }
        await this.visitEdges(this.getOutgoingEdges(node.id, flowDef, exit.exitId), flowDef, tail, visitNode);
        break;
      }

      case 'loop': {
        const loopData = node.data as LoopNodeData;
        ctx.requireTemp(loopData.arrayVariable);
        const arrayValue = ctx.getTemp(loopData.arrayVariable);
        const items = Array.isArray(arrayValue) ? arrayValue : [];
        if (!Array.isArray(arrayValue)) {
          await this.log(ctx, node, 'warn', `Loop: temp variable '${loopData.arrayVariable}' is not an array (got ${arrayValue === undefined ? 'undefined' : typeof arrayValue}) — skipping loop body`);
        }

        const requestedMax = loopData.maxIterations && loopData.maxIterations > 0 ? loopData.maxIterations : MAX_LOOP_ITERATIONS_DEFAULT;
        const effectiveMax = Math.min(requestedMax, MAX_LOOP_ITERATIONS_HARD_CAP);
        const toProcess = items.slice(0, effectiveMax);
        if (items.length > toProcess.length) {
          await this.log(ctx, node, 'warn', `Loop: '${loopData.arrayVariable}' has ${items.length} items, only processing the first ${toProcess.length} (max iterations)`);
        }

        // Save/restore around the loop so re-entering it later in the same
        // flow (or nesting a loop that happens to reuse the same item
        // variable name) doesn't leave a stale item behind once this loop
        // is done.
        const previousItem = ctx.getTemp(loopData.itemVariable);
        const previousIndex = ctx.getTemp(`${loopData.itemVariable}_index`);

        const bodyEdges = this.getOutgoingEdges(node.id, flowDef, 'body');
        const outerIteration = ctx.trace?.iteration;
        for (let i = 0; i < toProcess.length; i++) {
          ctx.setTemp(loopData.itemVariable, toProcess[i]);
          ctx.setTemp(`${loopData.itemVariable}_index`, i);
          if (ctx.trace) ctx.trace.iteration = i;
          await this.log(ctx, node, 'debug', `Loop: iteration ${i + 1}/${toProcess.length}`);
          // Never tail: the next iteration and the 'after' branch still wait behind the body.
          await this.visitEdges(bodyEdges, flowDef, false, visitNode);
        }
        if (ctx.trace) ctx.trace.iteration = outerIteration;

        ctx.setTemp(loopData.itemVariable, previousItem);
        ctx.setTemp(`${loopData.itemVariable}_index`, previousIndex);

        await this.visitEdges(this.getOutgoingEdges(node.id, flowDef, 'after'), flowDef, tail, visitNode);
        break;
      }
    }
  }

  /**
   * Runs subflow call.subflowId inside this execution (#41) and returns the exit it reached. Throws when
   * the subflow is missing, elsewhere, not approved, too deep, a parameter does not fit its type, it
   * fails, runs past its time limit or ends without reaching an exit.
   */
  private async callSubflow(call: SubflowCallNodeData, ctx: ExecutionContext, client: FlowQueryClient): Promise<SubflowExit> {
    if (ctx.depth >= SUBFLOW_MAX_DEPTH) throw new Error(`Subflows nested more than ${SUBFLOW_MAX_DEPTH} deep`);
    // Read for every call: a change to the subflow applies at once (his decision 6).
    const row = call.subflowId ? await this.prisma.botFlow.findUnique({ where: { id: call.subflowId } }) : null;
    if (!row || row.kind !== 'subflow') throw new Error(`Subflow ${call.subflowId || '(none chosen)'} does not exist`);
    if (row.serverConfigId !== ctx.configId || row.virtualServerId !== ctx.sid) throw new Error(`Subflow '${row.name}' belongs to another virtual server`);
    const raw = JSON.parse(row.flowData);
    // A test writes nothing, so it may run an imported subflow before the admin approved it.
    if (raw?.imported && !row.approvedAt && !ctx.trace) throw new Error(`Subflow '${row.name}' is imported and not approved by an admin yet`);
    const def = normalizeFlowData(raw);
    const start = def.nodes.find((n) => n.type === 'subflowStart');
    if (!start) throw new Error(`Subflow '${row.name}' has no Start node`);

    const params: Record<string, string> = {};
    for (const p of (start.data as SubflowStartNodeData).params ?? []) {
      const value = await ctx.resolveTemplate(call.params?.[p.name] ?? '');
      const checked = normalizeVariableValue(value, asVariableType(p.type));
      if (!checked.ok) throw new Error(`Subflow '${row.name}', parameter '${p.name}': ${checked.error}`);
      params[p.name] = checked.value;
    }

    await this.log(ctx, null, 'info', `Calling subflow '${row.name}' (version ${row.version})`);
    const sub = ctx.forSubflow(row.id, row.name, params, Date.now() + call.timeoutSeconds * 1000);
    try {
      // Never tail: the caller goes on after it, so a Delay inside cannot survive a restart.
      await this.visitor(sub, ctx.trace ? client : this.gatedClient(sub))(start, def, false);
    } catch (err: any) {
      if (err instanceof SubflowExit) {
        await this.log(ctx, null, 'info', `Subflow '${row.name}' ended at exit '${err.name}'`);
        return err;
      }
      if (err instanceof ExecutionEnded || err instanceof FlowTestReadLimit || err instanceof NodeVisitLimit || err instanceof MissingVariableError) throw err;
      throw new Error(`Subflow '${row.name}': ${err.message}`);
    } finally {
      ctx.adoptFromSubflow(sub);
    }
    throw new Error(`Subflow '${row.name}' ended without reaching an exit`);
  }

  /**
   * Runs an action; with a Retry setting (RetrySetting) a transient failure is tried again after
   * 2 s, 4 s, 8 s ... until the attempts are used up, then the last error is thrown. temp.attempts
   * holds how many were made. Not resumable: a restart during the wait interrupts the execution.
   */
  private async executeWithRetry(node: FlowNode, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const attempts = Math.min(Math.max(1, Math.floor(Number((node.data as any).retryAttempts)) || 1), RETRY_MAX_ATTEMPTS);
    ctx.answerLost = false;
    for (let attempt = 1; ; attempt++) {
      ctx.attempt = attempt;
      try {
        await this.executeAction(node, ctx, client);
        if (attempts > 1) ctx.setTemp('attempts', attempt);
        return;
      } catch (err: any) {
        if (attempts > 1) ctx.setTemp('attempts', attempt);
        if (attempt >= attempts || !isTransientError(err)) throw err;
        // A test neither waits nor tries again; it says a real run would.
        if (ctx.trace) { ctx.trace.effect({ kind: 'note', code: 'retryNotRun' }); throw err; }
        ctx.answerLost ||= answerLost(err);
        const wait = retryWaitMs(attempt + 1, err);
        await this.log(ctx, node, 'warn', `Attempt ${attempt} of ${attempts} failed with a passing error, trying again in ${wait / 1000} s: ${err.message}`);
        await this.pause(ctx, wait);
      }
    }
  }

  private async executeAction(
    node: FlowNode,
    ctx: ExecutionContext,
    client: FlowQueryClient,
  ): Promise<void> {
    const data = node.data as any;
    const actionType = data.actionType as string;

    await this.log(ctx, node, 'info', `Executing action: ${actionType}`);
    if (ctx.trace) ctx.trace.simulating = false;

    try {
      // A test describes what a music bot would be told; it never reaches the bot or its database row.
      if (ctx.trace && actionType.startsWith('voice')) return await this.describeVoice(actionType, data, ctx);
      switch (actionType) {
        case 'kick': await this.executeKick(data as KickActionData, ctx, client); break;
        case 'ban': await this.executeBan(data as BanActionData, ctx, client); break;
        case 'move': await this.executeMove(data as MoveActionData, ctx, client); break;
        case 'message': await this.executeMessage(data as MessageActionData, ctx, client); break;
        case 'poke': await this.executePoke(data as PokeActionData, ctx, client); break;
        case 'channelCreate': await this.executeChannelCreate(data as ChannelCreateActionData, ctx, client); break;
        case 'groupAddClient': await this.executeGroupAddClient(data as GroupAddClientActionData, ctx, client); break;
        case 'groupRemoveClient': await this.executeGroupRemoveClient(data as GroupRemoveClientActionData, ctx, client); break;
        case 'webquery': await this.executeWebQuery(data as WebQueryActionData, ctx, client); break;
        case 'webhook': await this.executeWebhook(data as WebhookActionData, ctx); break;
        case 'channelEdit': await this.executeChannelEdit(data as ChannelEditActionData, ctx, client); break;
        case 'channelDelete': await this.executeChannelDelete(data as ChannelDeleteActionData, ctx, client); break;
        case 'httpRequest': await this.executeHttpRequest(data as HttpRequestActionData, ctx); break;
        case 'afkMover': await this.executeAfkMover(data as AfkMoverActionData, ctx, client); break;
        case 'idleKicker': await this.executeIdleKicker(data as IdleKickerActionData, ctx, client); break;
        case 'pokeGroup': await this.executePokeGroup(data as PokeGroupActionData, ctx, client); break;
        case 'rankCheck': await this.executeRankCheck(data as RankCheckActionData, ctx, client); break;
        case 'tempChannelCleanup': await this.executeTempChannelCleanup(data as TempChannelCleanupActionData, ctx, client); break;
        case 'voicePlay': await this.executeVoicePlay(data, ctx); break;
        case 'voiceStop': await this.executeVoiceStop(data, ctx); break;
        case 'voiceJoinChannel': await this.executeVoiceJoinChannel(data, ctx); break;
        case 'voiceLeaveChannel': await this.executeVoiceLeaveChannel(data, ctx); break;
        case 'voiceVolume': await this.executeVoiceVolume(data, ctx); break;
        case 'voicePauseResume': await this.executeVoicePauseResume(data, ctx); break;
        case 'voiceSkip': await this.executeVoiceSkip(data, ctx); break;
        case 'voiceSeek': await this.executeVoiceSeek(data, ctx); break;
        case 'generateCode': await this.executeGenerateCode(data, ctx); break;
        case 'countOnlineInGroups': await this.executeCountOnlineInGroups(data as CountOnlineInGroupsActionData, ctx, client); break;
        case 'listMembership': await this.executeListMembership(data as ListMembershipActionData, ctx); break;
        case 'voiceTts': await this.executeVoiceTts(data, ctx); break;
        case 'supportEnqueue': await this.executeSupportEnqueue(data as SupportEnqueueActionData, ctx, client); break;
        case 'exclusiveGroups': await this.executeExclusiveGroups(data as ExclusiveGroupsActionData, ctx, client); break;
        case 'serverName': await this.executeServerName(data as ServerNameActionData, ctx, client); break;
        case 'inactiveChannels': await this.executeInactiveChannels(data as InactiveChannelsActionData, ctx, client, node.id); break;
        case 'inactiveClients': await this.executeInactiveClients(data as InactiveClientsActionData, ctx, client); break;
        case 'rankBonus': await this.executeRankBonus(data as RankBonusActionData, ctx, node); break;
        case 'channelPool': await this.executeChannelPool(data as ChannelPoolActionData, ctx, client); break;
        case 'animatedChannel':
          // Animation lifecycle managed by BotEngine (not per-execution)
          await this.log(ctx, node, 'info', 'Animation managed by engine');
          ctx.trace?.effect({ kind: 'note', code: 'animationManagedByEngine' });
          return;
        default:
          await this.log(ctx, node, 'warn', `Unknown action type: ${actionType}`);
          return;
      }
      if (!ctx.trace) await this.log(ctx, node, 'info', ACTION_DONE + actionType);
    } catch (err: any) {
      rethrowStop(err);
      // A request aborted because the run was cancelled or its time is up: that ends the run, the action did not fail.
      if (err?.code === AxiosError.ERR_CANCELED) await this.checkGoing(ctx);
      if (!(err instanceof NothingDone)) {
        await this.log(ctx, node, 'error', `Action '${actionType}' failed: ${err.message}`);
        if (ctx.trace?.step) ctx.trace.step.error = err.message;
        throw err;
      }
      await this.log(ctx, node, 'warn', err.message);
    }
    for (const name of (ctx.strict && ACTION_COUNTS[actionType]) || []) ctx.declareTemp(name);
  }

  /** Who a kick, ban or move is about, for the moderation file (#703). A test changes nothing, so it records nobody. */
  private async personFor(ctx: ExecutionContext, clid: unknown): Promise<Person | null> {
    if (ctx.trace || !clid) return null;
    const known = ctx.answerLost ? ctx.people.get(String(clid)) : undefined;
    if (known) return known;
    let client: WebQueryClient;
    try { client = this.connectionPool.getBotClient(ctx.configId); } catch { return null; }
    const person = await whoIs(client, ctx.sid, String(clid));
    if (person) ctx.people.set(String(clid), person);
    return person;
  }

  private async history(ctx: ExecutionContext, record: ModerationRecord): Promise<void> {
    if (ctx.trace) return;
    await recordModeration(this.prisma, this.historyOrigin(ctx), [record]);
  }

  private historyOrigin(ctx: ExecutionContext): ModerationOrigin {
    return { serverConfigId: ctx.configId, sid: ctx.sid, source: 'flow', actor: ctx.run.flowName };
  }

  private async executeKick(data: KickActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const clid = ctx.eventField('clid');
    const reasonMsg = await ctx.resolveTemplate(data.reasonMsg || '');
    const person = await this.personFor(ctx, clid);
    await client.executePost(ctx.sid, 'clientkick', {
      clid,
      reasonid: data.reasonId,
      reasonmsg: reasonMsg || undefined,
    });
    await this.history(ctx, { person, kind: kickKind(data.reasonId), reason: reasonMsg });
  }

  private async executeBan(data: BanActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const clid = ctx.eventField('clid');
    const reason = data.reason ? await ctx.resolveTemplate(data.reason) : undefined;
    const person = await this.personFor(ctx, clid);
    const made = await client.executePost(ctx.sid, 'banclient', {
      clid,
      time: data.duration || 0,
      banreason: reason,
    });
    await this.history(ctx, { person, kind: 'ban', reason, durationSeconds: data.duration, banids: banidsOf(made) });
  }

  private async executeMove(data: MoveActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const clid = ctx.eventField('clid');
    const cid = await ctx.resolveTemplate(data.channelId);
    await client.executePost(ctx.sid, 'clientmove', { clid, cid });
    await this.history(ctx, { person: await this.personFor(ctx, clid), kind: 'move', channelId: cid });
    // Someone is in a channel this execution created: the query client can leave it now.
    if (ctx.createdChannels.some((c) => c.cid === String(cid))) await this.leaveCreatedChannels(ctx, client);
  }

  /**
   * Moves the triggering client into the queue's waiting channel; the queue job queues them on its next
   * look, the same way as someone who walks in (his decision). Skipped with a warning, the flow going on,
   * when that would not queue them: no such queue on this virtual server, switched off, the client is a
   * supporter of it, or nobody may queue while no supporter is available.
   */
  private async executeSupportEnqueue(data: SupportEnqueueActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const skip = (why: string) => { throw new NothingDone(`Not queued: ${why}`); };
    const queueId = Number.parseInt(await ctx.resolveTemplate(String(data.queueId ?? '')), 10);
    const queue = Number.isInteger(queueId)
      ? await this.prisma.supportQueue.findFirst({ where: { id: queueId, serverConfigId: ctx.configId, sid: ctx.sid } })
      : null;
    if (!queue) return skip(`no support queue ${data.queueId || '(none chosen)'} on this virtual server`);
    if (!queue.enabled) return skip(`support queue #${queue.id} is switched off`);
    const settings = parseSupportSettings(queue.settings);
    const clients = parseClientList(await client.execute(ctx.sid, 'clientlist', { '-uid': '', '-away': '', '-groups': '' }));
    const me = clients.find((c) => String(c.clid) === String(ctx.eventField('clid')));
    if (!me) return skip(`client ${ctx.eventData.clid || '(no event.clid)'} is not online`);
    if (isSupporter(me, settings)) return skip(`${me.nickname} is a supporter of "${settings.name}"`);
    if (me.cid === queue.channelId) return void (await this.log(ctx, null, 'info', `${me.nickname} is already in the waiting channel of "${settings.name}"`));
    if (!settings.queueWithoutSupporter && !clients.some((c) => isAvailableSupporter(c, settings))) {
      return skip(`no supporter of "${settings.name}" is available and the queue takes nobody then`);
    }
    await clientMoveTolerating770(client, ctx.sid, String(me.clid), String(queue.channelId));
    await this.history(ctx, { person: me, kind: 'move', channelId: queue.channelId });
  }

  private async executeMessage(data: MessageActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const msg = await ctx.resolveTemplate(data.message);
    const target = data.target ? await ctx.resolveTemplate(data.target) : data.targetMode === 1 ? ctx.eventField('clid') : ctx.eventData.clid;

    // TS3 channel messages always go to the query client's current channel.
    // If a specific channel is targeted, move the query client there first, then move back.
    if (data.targetMode === 2 && target) {
      const whoami = await client.execute(ctx.sid, 'whoami');
      const myClid = whoami?.[0]?.client_id;
      const myCid = whoami?.[0]?.client_channel_id;
      if (myClid) {
        const alreadyInTarget = myCid !== undefined && String(myCid) === String(target);
        // Flow executions aren't serialized, so a concurrent flow can move the shared
        // query client between our whoami read and this clientmove - tolerate the
        // resulting TS error 770 "already member of channel" instead of failing the flow.
        // One piece from here on: a cancel between the commands would leave the query client in the other channel.
        const direct = client.raw ?? client;
        if (!alreadyInTarget) await clientMoveTolerating770(direct, ctx.sid, myClid, target);
        await direct.executePost(ctx.sid, 'sendtextmessage', { targetmode: 2, msg });
        // Move back to original channel
        if (!alreadyInTarget && myCid) {
          await clientMoveTolerating770(direct, ctx.sid, myClid, myCid);
        }
        return;
      }
    }

    await client.executePost(ctx.sid, 'sendtextmessage', {
      targetmode: data.targetMode,
      target,
      msg,
    });
  }

  private async executePoke(data: PokeActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const clid = ctx.eventField('clid');
    const msg = await ctx.resolveTemplate(data.message);
    await client.executePost(ctx.sid, 'clientpoke', { clid, msg });
  }

  private async executeChannelCreate(data: ChannelCreateActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const resolved: Record<string, string> = {};
    for (const [key, val] of Object.entries(data.params || {})) {
      resolved[key] = await ctx.resolveTemplate(val);
    }
    // TeamSpeak moves the creating query client into the new channel, and while it sits there
    // a temporary channel is never empty, so never deleted. Leaving right away would delete it
    // before a "Move" node puts anyone in, so it leaves once someone is moved in or the
    // execution ends (leaveCreatedChannels). Until then no other execution on this server may
    // create a channel: that would pull the shared query client out and delete this one.
    // A test creates nothing, so it neither queues behind nor holds up a real create, and has no query client to bring back.
    if (ctx.trace) {
      const cid = (await client.executePost(ctx.sid, 'channelcreate', resolved))[0].cid;
      ctx.setTemp('lastCreatedChannelId', cid);
      return;
    }
    // shortcut: a cancelled execution stays in this queue until its turn (it sends nothing then), give the lock a signal if that ever holds others up.
    if (!ctx.releaseChannelLock) ctx.releaseChannelLock = await acquireChannelCreateLock(`${ctx.configId}:${ctx.sid}`);
    let result: any;
    let who: any;
    try {
      who = (await client.execute(ctx.sid, 'whoami'))?.[0];
      result = await client.executePost(ctx.sid, 'channelcreate', resolved);
    } finally {
      if (!result?.[0]?.cid && !ctx.createdChannels.length) this.releaseChannelLock(ctx);
    }
    if (result?.[0]?.cid) {
      const cid = String(result[0].cid);
      ctx.setTemp('lastCreatedChannelId', cid);
      if (who?.client_id && who.client_channel_id !== undefined) {
        const now = String(who.client_channel_id);
        // A second create in the same execution starts from inside the first one.
        const home = ctx.createdChannels.find((c) => c.cid === now)?.home ?? now;
        ctx.createdChannels.push({ cid, home, clid: String(who.client_id) });
        // Kept on the row as well, so that after a crash the next start can still get the query client out (see markExecutionsInterrupted).
        try {
          await this.prisma.botExecution.update({ where: { id: ctx.executionId }, data: { createdChannels: JSON.stringify(ctx.createdChannels) } });
        } catch (err: any) {
          console.warn(`[BotEngine] Could not record channel ${cid} created by execution ${ctx.executionId}: ${err.message}`);
        }
      } else if (!ctx.createdChannels.length) {
        this.releaseChannelLock(ctx);
      }
    }
  }

  private releaseChannelLock(ctx: ExecutionContext): void {
    ctx.releaseChannelLock?.();
    ctx.releaseChannelLock = undefined;
  }

  /** Moves the query client out of the channels this execution created, back to where it was before - also after a cancel. */
  private async leaveCreatedChannels(ctx: ExecutionContext, gated: FlowQueryClient): Promise<void> {
    const client = gated.raw ?? gated;
    // The query client can only be in the newest one; every entry's home leads back to the first home.
    const last = ctx.createdChannels.splice(0).pop();
    try {
      if (!last) return;
      const now = (await client.execute(ctx.sid, 'whoami'))?.[0]?.client_channel_id;
      if (String(now) === last.cid) await clientMoveTolerating770(client, ctx.sid, last.clid, last.home);
    } catch (err: any) {
      await this.log(ctx, null, 'warn', `Could not move the query client out of created channel ${last?.cid}: ${err.message}`);
    } finally {
      this.releaseChannelLock(ctx);
    }
  }

  private async executeGroupAddClient(data: GroupAddClientActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const cldbid = ctx.eventField('client_database_id');
    const sgid = await ctx.resolveTemplate(data.groupId);
    await client.executePost(ctx.sid, 'servergroupaddclient', { sgid, cldbid });
  }

  private async executeGroupRemoveClient(data: GroupRemoveClientActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const cldbid = ctx.eventField('client_database_id');
    const sgid = await ctx.resolveTemplate(data.groupId);
    await client.executePost(ctx.sid, 'servergroupdelclient', { sgid, cldbid });
  }

  private async executeWebQuery(data: WebQueryActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const resolved: Record<string, string> = {};
    for (const [key, val] of Object.entries(data.params || {})) {
      resolved[key] = await ctx.resolveTemplate(val);
    }

    // Support inline params in command string: "clientinfo clid=5" → command="clientinfo", params={clid:"5"}
    let command = await ctx.resolveTemplate(data.command);
    const spaceIdx = command.indexOf(' ');
    if (spaceIdx > 0) {
      const inlinePart = command.substring(spaceIdx + 1);
      command = command.substring(0, spaceIdx);
      for (const pair of inlinePart.split(/\s+/)) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx > 0) {
          const k = pair.substring(0, eqIdx);
          const v = pair.substring(eqIdx + 1);
          if (!resolved[k]) resolved[k] = v;
        }
      }
    }

    // H7: WebQuery command whitelist
    if (!ALLOWED_WEBQUERY_COMMANDS.has(command.toLowerCase())) {
      throw new Error(`WebQuery command "${command}" is not allowed in bot flows`);
    }

    // Kicks, bans and moves sent this way (the anti-flood template does) belong into the moderation file like those of their own nodes.
    const kind = ({ clientkick: kickKind(resolved.reasonid), banclient: 'ban', banadd: 'ban', clientmove: 'move' } as Record<string, ModerationActionKind | undefined>)[command.toLowerCase()];
    const named = isClientUid(resolved.uid) ? { uid: resolved.uid, nickname: resolved.lastnickname ?? '' } : null;
    const person = kind ? (await this.personFor(ctx, resolved.clid)) ?? named : null;

    const result = await client.executePost(ctx.sid, command, resolved);
    if (kind) await this.history(ctx, { person, kind, reason: resolved.reasonmsg || resolved.banreason, channelId: resolved.cid, durationSeconds: resolved.time, banids: banidsOf(result) });
    if (command.toLowerCase() === 'bandel' && !ctx.trace) await recordUnban(this.prisma, this.historyOrigin(ctx), [Number(resolved.banid)]);
    ctx.setTemp('lastResult', JSON.stringify(result));
    // Stores the FULL result array (e.g. every row of a `clientlist`), not
    // just the first element - needed so a Loop node can iterate over it.
    // Single-row commands (clientinfo, serverinfo, ...) still work via
    // {{temp.name.0.field}} - previously {{temp.name.field}} - the `.0.`
    // (documented in PlaceholderReference) is the one-time migration a flow
    // built before this change needs for those.
    if (data.storeAs) {
      ctx.setTemp(data.storeAs, result);
    }
  }

  private async executeWebhook(data: WebhookActionData, ctx: ExecutionContext): Promise<void> {
    try {
      await this.sendWebhook(data, ctx);
    } catch (err: any) {
      throw this.maskedError(err, ctx);
    }
  }

  private async sendWebhook(data: WebhookActionData, ctx: ExecutionContext): Promise<void> {
    const { url, headers, body } = await this.resolveRequest(data, ctx);

    // C3: SSRF protection
    const urlCheck = await this.ssrf.validateUrl(url);
    const blocked = urlCheck.valid ? null : `Webhook URL blocked: ${urlCheck.error}`;
    if (ctx.trace) return this.describeRequest(ctx, data.method || 'POST', url, headers, body, blocked, data.storeAs, data.testResponse, 10000);
    if (blocked) throw new Error(blocked);

    const response = await axios({
      method: (data.method || 'POST') as any,
      url,
      headers,
      data: parseRequestBody(body),
      timeout: 10000,
      signal: await this.requestSignal(ctx),
      ...this.ssrf.axiosOptions,
    });
    if (data.storeAs) {
      ctx.setTemp(data.storeAs, response.data);
    }
  }

  private async executeChannelEdit(data: ChannelEditActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const cid = await ctx.resolveTemplate(data.channelId);
    const resolved: Record<string, string> = { cid };
    for (const [key, val] of Object.entries(data.params || {})) {
      resolved[key] = await ctx.resolveTemplate(val);
    }
    await client.executePost(ctx.sid, 'channeledit', resolved);
  }

  private async executeChannelDelete(data: ChannelDeleteActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const cid = await ctx.resolveTemplate(data.channelId);
    await client.executePost(ctx.sid, 'channeldelete', { cid, force: data.force ? 1 : 0 });
  }

  private async executeHttpRequest(data: HttpRequestActionData, ctx: ExecutionContext): Promise<void> {
    try {
      await this.sendHttpRequest(data, ctx);
    } catch (err: any) {
      throw this.maskedError(err, ctx);
    }
  }

  /** An error of a request that may have carried secrets, with their values replaced (a body that is no JSON is quoted in the message). */
  private maskedError(err: any, ctx: ExecutionContext): unknown {
    if (ctx.secretValues.size && err && typeof err.message === 'string') err.message = maskValues(err.message, ctx.secretValues);
    return err;
  }

  /**
   * Address, headers and body of an HTTP Request or Webhook node with placeholders filled in. A
   * {{secret.name}} is taken only from the node's own text, never from a value a placeholder brings
   * in (a nickname cannot pull a secret into the request), and only when the address's host is one the
   * secret allows. A test run puts *** in its place and reads no value.
   */
  private async resolveRequest(data: { url: string; headers?: Record<string, string>; body?: string }, ctx: ExecutionContext): Promise<{ url: string; headers: Record<string, string>; body: string | undefined }> {
    const texts = [data.url, data.body ?? '', ...Object.values(data.headers ?? {})];
    const names = [...new Set(texts.flatMap((t) => [...String(t ?? '').matchAll(SECRET_REF_PATTERN)].map((m) => m[1])))];
    const secrets = names.length ? await loadSecrets(this.prisma, ctx.configId, ctx.sid, names) : new Map();
    for (const name of names) {
      const s = secrets.get(name);
      if (!s) throw new Error(`Secret "${name}" does not exist on this virtual server`);
      if (s.value === null && !ctx.trace) throw new Error(`Secret "${name}" cannot be decrypted with the current ENCRYPTION_KEY; set its value again on the Secrets card`);
    }
    const fill = async (text: string): Promise<string> => {
      if (!names.length) return ctx.resolveTemplate(text);
      const parts = text.split(SECRET_REF_PATTERN); // even: plain text, odd: a secret name
      let out = '';
      for (let i = 0; i < parts.length; i++) {
        if (i % 2 === 0) { out += await ctx.resolveTemplate(parts[i]); continue; }
        const value = ctx.trace ? MASKED_VALUE : secrets.get(parts[i])!.value!;
        if (!ctx.trace) ctx.secretValues.add(value);
        out += value;
      }
      return out;
    };
    const url = await fill(data.url);
    const body = data.body ? await fill(data.body) : undefined;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(data.headers ?? {})) headers[k] = await fill(v);
    if (names.length) {
      let host = '';
      try { host = new URL(url).hostname; } catch { /* no valid address: no host is allowed */ }
      // A test with the whole address in a secret sees only *** there: no host to check, the real run checks it.
      for (const name of (host || !ctx.trace ? names : [])) {
        if (!host || !secretHostAllowed(host, secrets.get(name)!.allowedHosts)) {
          throw new Error(`Secret "${name}" may not be sent to ${host ? `host ${host}` : 'this address'}: it is allowed only for ${secrets.get(name)!.allowedHosts.join(', ')}`);
        }
      }
    }
    return { url, headers, body };
  }

  private async sendHttpRequest(data: HttpRequestActionData, ctx: ExecutionContext): Promise<void> {
    const { url, headers, body } = await this.resolveRequest(data, ctx);

    // C3: SSRF protection
    const urlCheck = await this.ssrf.validateUrl(url);
    const blocked = urlCheck.valid ? null : `HTTP request URL blocked: ${urlCheck.error}`;
    if (ctx.trace) return this.describeRequest(ctx, data.method || 'GET', url, headers, body, blocked, data.storeAs, data.testResponse, 15000);
    if (blocked) throw new Error(blocked);

    const response = await axios({
      method: (data.method || 'GET') as any,
      url,
      headers,
      data: parseRequestBody(body),
      timeout: 15000,
      signal: await this.requestSignal(ctx),
      ...this.ssrf.axiosOptions,
      transformResponse: [(data) => data], // Return raw response, don't auto-parse JSON
    });
    if (data.storeAs) {
      // Try to parse JSON so nested dot-access (e.g. {{temp.apiResult.field}}) works
      let stored: any = response.data;
      if (typeof stored === 'string') {
        try {
          stored = JSON.parse(stored);
        } catch {
          // Not JSON — keep as plain string
        }
      }
      ctx.setTemp(data.storeAs, stored);
    }
  }

  /**
   * A test's HTTP request: shown, never sent; fails where the real one would before sending. Its answer is the
   * node's test response when it has one (#51) - stored or failing the way a real answer would, with the same
   * axios error shape so Retry and the error output treat it alike - else unknown, and storeAs stays empty.
   */
  private describeRequest(
    ctx: ExecutionContext, method: string, url: string, headers: Record<string, string>,
    body: string | undefined, blocked: string | null, storeAs: string | undefined,
    testResponse: unknown, timeoutMs: number,
  ): void {
    const trace = ctx.trace!;
    const mock = readFlowTestResponse(testResponse);
    trace.effect({ kind: 'http', method, url, headers: maskHeaders(headers), ...(body !== undefined && { body }), ...(blocked && { blocked }), ...(mock && { mock }) });
    if (blocked) throw new Error(blocked);
    parseRequestBody(body); // the real request sends the body as parsed JSON, so text that is no JSON fails it
    if (mock) {
      const status = mock.status ?? 0;
      if (mock.kind === 'httpError') throw new AxiosError(`Request failed with status code ${status} (test response)`, status >= 500 ? 'ERR_BAD_RESPONSE' : 'ERR_BAD_REQUEST', undefined, undefined, { status } as any);
      if (mock.kind === 'timeout') throw new AxiosError(`timeout of ${timeoutMs}ms exceeded (test response)`, 'ECONNABORTED');
      if (mock.kind === 'networkError') throw new AxiosError('connect ECONNREFUSED (test response)', 'ECONNREFUSED');
      if (storeAs) {
        let stored: unknown = mock.body ?? '';
        try { stored = JSON.parse(stored as string); } catch { /* not JSON: kept as text, like a real answer */ }
        ctx.setTemp(storeAs, stored);
      }
      return;
    }
    if (storeAs) {
      trace.simulating = true;
      ctx.setTemp(storeAs, '');
      trace.effect({ kind: 'note', code: 'responseUnknown' });
    }
  }

  private async executeAfkMover(data: AfkMoverActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const afkCid = await ctx.resolveTemplate(data.afkChannelId);
    const thresholdSec = data.idleThresholdSeconds || 300;
    const exemptIds = data.exemptGroupIds
      ? (await ctx.resolveTemplate(data.exemptGroupIds)).split(',').map(s => s.trim()).filter(Boolean)
      : [];
    const exemptChannelIds = data.exemptChannelIds
      ? (await ctx.resolveTemplate(data.exemptChannelIds)).split(',').map(s => s.trim()).filter(Boolean)
      : [];

    const mutedOnly = data.mutedOnly || '';
    const clients = await client.executePost(ctx.sid, 'clientlist', { '-uid': '', '-times': '', '-groups': '', ...(mutedOnly && { '-voice': '' }) });
    if (!Array.isArray(clients)) return;

    let movedCount = 0;
    const refused: string[] = [];
    for (const cl of clients) {
      // Skip query clients
      if (String(cl.client_type) === '1') continue;
      if (mutedOnly) {
        const mic = String(cl.client_input_muted) === '1', speakers = String(cl.client_output_muted) === '1';
        if (!(mutedOnly === 'input' ? mic : mutedOnly === 'output' ? speakers : mic || speakers)) continue;
      }
      // Skip clients already in the AFK channel
      if (String(cl.cid) === String(afkCid)) continue;
      // Skip clients sitting in an exempt channel (e.g. a lobby/waiting room)
      if (exemptChannelIds.length > 0 && exemptChannelIds.includes(String(cl.cid))) continue;
      // Check idle time
      const idleMs = Number.parseInt(cl.client_idle_time) || 0;
      if (idleMs / 1000 < thresholdSec) continue;
      // Check exempt groups
      if (exemptIds.length > 0 && cl.client_servergroups) {
        const clientGroups = String(cl.client_servergroups).split(',');
        if (exemptIds.some(g => clientGroups.includes(g))) continue;
      }
      try {
        await client.executePost(ctx.sid, 'clientmove', { clid: cl.clid, cid: afkCid });
        await this.history(ctx, { person: personOf(cl), kind: 'move', channelId: afkCid });
        movedCount++;
      } catch (err: any) {
        rethrowStop(err);
        refused.push(`"${cl.client_nickname}": ${err.message}`);
      }
    }
    await this.warnRefused(ctx, 'AFK Mover: could not move', refused);
    ctx.setTemp('afkMovedCount', movedCount);
  }

  private async executeIdleKicker(data: IdleKickerActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const thresholdSec = data.idleThresholdSeconds || 1800;
    const reason = data.reason ? await ctx.resolveTemplate(data.reason) : 'Idle timeout';
    const exemptIds = data.exemptGroupIds
      ? (await ctx.resolveTemplate(data.exemptGroupIds)).split(',').map(s => s.trim()).filter(Boolean)
      : [];

    const clients = await client.executePost(ctx.sid, 'clientlist', { '-uid': '', '-times': '', '-groups': '' });
    if (!Array.isArray(clients)) return;

    let kickedCount = 0;
    const refused: string[] = [];
    for (const cl of clients) {
      if (String(cl.client_type) === '1') continue;
      const idleMs = Number.parseInt(cl.client_idle_time) || 0;
      if (idleMs / 1000 < thresholdSec) continue;
      if (exemptIds.length > 0 && cl.client_servergroups) {
        const clientGroups = String(cl.client_servergroups).split(',');
        if (exemptIds.some(g => clientGroups.includes(g))) continue;
      }
      try {
        await client.executePost(ctx.sid, 'clientkick', { clid: cl.clid, reasonid: 5, reasonmsg: reason });
        await this.history(ctx, { person: personOf(cl), kind: 'kick', reason });
        kickedCount++;
      } catch (err: any) {
        rethrowStop(err);
        refused.push(`"${cl.client_nickname}": ${err.message}`);
      }
    }
    await this.warnRefused(ctx, 'Idle Kicker: could not kick', refused);
    ctx.setTemp('idleKickedCount', kickedCount);
  }

  private async executePokeGroup(data: PokeGroupActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const sgid = await ctx.resolveTemplate(data.groupId);
    const msg = await ctx.resolveTemplate(data.message);

    // Get all members of the group
    const groupClients = await client.executePost(ctx.sid, 'servergroupclientlist', { sgid });
    if (!Array.isArray(groupClients) || groupClients.length === 0) return;
    const cldbids = new Set(groupClients.map((gc: any) => String(gc.cldbid)));

    // Get online clients to map cldbid → clid
    const onlineClients = await client.executePost(ctx.sid, 'clientlist', {});
    if (!Array.isArray(onlineClients)) return;

    let pokedCount = 0;
    const refused: string[] = [];
    for (const cl of onlineClients) {
      if (String(cl.client_type) === '1') continue;
      if (!cldbids.has(String(cl.client_database_id))) continue;
      try {
        await client.executePost(ctx.sid, 'clientpoke', { clid: cl.clid, msg });
        pokedCount++;
      } catch (err: any) {
        rethrowStop(err);
        refused.push(`"${cl.client_nickname}": ${err.message}`);
      }
    }
    await this.warnRefused(ctx, 'Poke Group: could not poke', refused);
    ctx.setTemp('pokedCount', pokedCount);
  }

  private async executeRankCheck(data: RankCheckActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    // Per-client detail (computed hours, group membership, why a client was
    // or wasn't promoted) is verbose - every eligible client, every tick.
    // Off by default; toggle via Settings > Debug (or RANK_CHECK_DEBUG=1 on
    // first boot, before the setting has been saved) to see it while diagnosing.
    // Promotions, errors, and the per-tick summary always log regardless.
    const RANK_CHECK_DEBUG = isDebugEnabled('rankCheck');

    // ranks is JSON: [{ "hours": 10, "groupId": "7" }, { "hours": 50, "groupId": "8" }]
    let ranks: Array<{ hours: number; groupId: string }>;
    const ranksText = await ctx.resolveTemplate(data.ranks);
    try {
      ranks = JSON.parse(ranksText);
    } catch {
      throw new Error('Invalid ranks JSON in rankCheck action');
    }
    if (!Array.isArray(ranks) || ranks.length === 0) return;

    // Sort ranks descending by hours so highest rank is checked first
    ranks.sort((a, b) => b.hours - a.hours);

    const excludeIds = data.excludeGroupIds
      ? (await ctx.resolveTemplate(data.excludeGroupIds)).split(',').map(s => s.trim()).filter(Boolean)
      : [];

    const clients = await client.executePost(ctx.sid, 'clientlist', { '-times': '', '-groups': '' });
    if (!Array.isArray(clients)) return;

    const mode = data.mode || 'accumulatedTime';
    let promoted = 0;
    const refused: string[] = [];
    let eligible = 0;
    for (const cl of clients) {
      // ServerQuery connections (the bot itself, EventBridge, etc.) are never rank-checked.
      if (String(cl.client_type) === '1') continue;

      const clientGroups = String(cl.client_servergroups || '').split(',');
      if (excludeIds.length > 0 && excludeIds.some(g => clientGroups.includes(g))) continue;

      // A test asks clientinfo for a few clients only: each is a query against the server's flood limit.
      if (ctx.trace && mode !== 'firstConnectionAge' && eligible >= FLOW_TEST_RANK_CHECK_MAX) {
        ctx.trace.effect({ kind: 'note', code: 'rankCheckCapped' });
        break;
      }
      eligible++;
      const cldbid = String(cl.client_database_id);

      let totalHours: number;
      if (mode === 'firstConnectionAge') {
        // Time since this client's TS database record was first created,
        // regardless of how much of it was actually spent online.
        const createdUnix = Number.parseInt(cl.client_created) || 0;
        if (!createdUnix) continue;
        totalHours = (Date.now() / 1000 - createdUnix) / 3600;
      } else {
        // Total time actually spent connected, accumulated across sessions.
        // connection_connected_time is NOT part of clientlist's response
        // under any flag combination (-times only adds client_idle_time/
        // client_created/client_lastconnected) - it's only returned by the
        // per-client clientinfo command, hence the extra call here.
        let connectionTime = 0;
        try {
          const info = await client.execute(ctx.sid, 'clientinfo', { clid: String(cl.clid) });
          const infoObj = Array.isArray(info) ? info[0] : info;
          connectionTime = (Number.parseInt(infoObj?.connection_connected_time) || 0) / 1000;
        } catch (err: any) {
          rethrowStop(err);
          console.warn(`[BotEngine] Rank Check: clientinfo failed for clid=${cl.clid} (cldbid=${cldbid}): ${err.message}`);
          continue;
        }

        // `connection_connected_time` is cumulative since the CURRENT
        // session started, not since the last time we checked - naively
        // adding it to the stored total on every tick would recount the
        // same session's time over and over as it keeps growing. Instead we
        // track the last-seen session position and only add the delta
        // since then; a value lower than what we last saw means the client
        // reconnected (a new session started), so the whole current value
        // is new elapsed time.
        const varName = `onlinetime_${cldbid}`;
        const lastSessionVarName = `onlinetime_${cldbid}_lastsession`;
        const storedSeconds = Number.parseFloat(await ctx.storedVariable(varName)) || 0;
        const lastSessionSeconds = Number.parseFloat(await ctx.storedVariable(lastSessionVarName)) || 0;
        const delta = connectionTime < lastSessionSeconds ? connectionTime : connectionTime - lastSessionSeconds;
        const totalSeconds = storedSeconds + Math.max(0, delta);
        await ctx.setVariable(varName, String(totalSeconds));
        await ctx.setVariable(lastSessionVarName, String(connectionTime));
        totalHours = totalSeconds / 3600;
      }

      if (RANK_CHECK_DEBUG) {
        console.log(`[BotEngine] Rank Check: cldbid=${cldbid} at ${totalHours.toFixed(4)}h (mode=${mode}), current groups=[${clientGroups.join(',')}]`);
      }

      let matchedRank = false;
      for (const rank of ranks) {
        if (totalHours >= rank.hours) {
          matchedRank = true;
          if (clientGroups.includes(rank.groupId)) {
            if (RANK_CHECK_DEBUG) console.log(`[BotEngine] Rank Check: cldbid=${cldbid} already has group ${rank.groupId}, skipping`);
            break;
          }
          try {
            await client.executePost(ctx.sid, 'servergroupaddclient', { sgid: rank.groupId, cldbid });
            promoted++;
            console.log(`[BotEngine] Rank Check: added cldbid=${cldbid} to group ${rank.groupId} (${totalHours.toFixed(2)}h >= ${rank.hours}h threshold, mode=${mode})`);
          } catch (err: any) {
            rethrowStop(err);
            console.warn(`[BotEngine] Rank Check: failed to add cldbid=${cldbid} to group ${rank.groupId}: ${err.message}`);
            refused.push(`"${cl.client_nickname}" to group ${rank.groupId}: ${err.message}`);
          }
          break; // Only assign highest eligible rank
        }
      }
      if (!matchedRank && RANK_CHECK_DEBUG) {
        console.log(`[BotEngine] Rank Check: cldbid=${cldbid} doesn't meet any rank threshold yet (lowest is ${Math.min(...ranks.map(r => r.hours))}h)`);
      }
    }
    await this.warnRefused(ctx, 'Rank Check: could not add', refused);
    ctx.setTemp('rankPromotedCount', promoted);
    console.log(`[BotEngine] Rank Check: ${clients.length} connection(s) seen, ${eligible} eligible (query clients and excluded groups filtered out), ${promoted} promoted`);
  }

  private async executeTempChannelCleanup(data: TempChannelCleanupActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const parentCid = await ctx.resolveTemplate(data.parentChannelId);
    const protectedStr = data.protectedChannelIds ? await ctx.resolveTemplate(data.protectedChannelIds) : '';
    const protectedSet = new Set(protectedStr.split(',').map(s => s.trim()).filter(Boolean));

    const channels = await client.execute(ctx.sid, 'channellist');
    if (!Array.isArray(channels)) return;

    let deleted = 0;
    const refused: string[] = [];
    for (const ch of channels) {
      const cid = String(ch.cid);
      const pid = String(ch.pid);
      const totalClients = Number.parseInt(ch.total_clients) || 0;

      if (pid !== parentCid) continue;
      if (protectedSet.has(cid)) continue;
      if (totalClients > 0) continue;

      try {
        await client.executePost(ctx.sid, 'channeldelete', { cid, force: 1 });
        deleted++;
      } catch (err: any) {
        rethrowStop(err);
        refused.push(`"${ch.channel_name}": ${err.message}`);
      }
    }
    await this.warnRefused(ctx, 'Temp Cleanup: could not delete', refused);
    ctx.setTemp('tempChannelsDeleted', deleted);
  }

  // --- Voice Action Methods ---

  /** A test's voice action: its resolved settings, and the same "botId is required" failure the real one has. */
  private async describeVoice(actionType: string, data: any, ctx: ExecutionContext): Promise<void> {
    const params: Record<string, string> = {};
    for (const key of ['botId', 'playlistId', 'songId', 'radioStationId', 'mode', 'channelId', 'volume', 'action', 'direction', 'position', 'text', 'language']) {
      if (data[key] !== undefined && data[key] !== '') params[key] = await ctx.resolveTemplate(String(data[key]));
    }
    if (data.channelPassword) params.channelPassword = MASKED_VALUE;
    ctx.trace!.effect({ kind: 'voice', action: actionType, params });
    if (actionType !== 'voiceTts' && !Number.parseInt(params.botId)) throw new Error(`${actionType}: botId is required`);
  }

  private getVoiceBotManager(): VoiceBotManager {
    if (!this.voiceBotManager) throw new Error('VoiceBotManager not initialized');
    return this.voiceBotManager;
  }

  private botFor(botId: number, action: string) {
    const bot = this.getVoiceBotManager().getBot(botId);
    if (!bot) throw new NothingDone(`${action}: music bot ${botId} not found, nothing done`);
    return bot;
  }

  private async executeVoicePlay(data: any, ctx: ExecutionContext): Promise<void> {
    const botId = Number.parseInt(await ctx.resolveTemplate(data.botId));
    if (!botId) throw new Error('Voice Play: botId is required');
    const idOf = async (value: unknown) => (value ? Number.parseInt(await ctx.resolveTemplate(String(value))) || 0 : 0);
    // "switch": a music schedule entry - replaces the previous entry's tracks, keeps requests
    const switchMode = data.mode === 'switch';
    const bot = this.getVoiceBotManager().getBot(botId);
    if (switchMode && (!bot || !['connected', 'playing', 'paused'].includes(bot.status))) {
      throw new Error('Voice Play: the bot is not connected');
    }
    if (!bot) throw new NothingDone(`Voice Play: music bot ${botId} not found, nothing done`);
    const songItem = (song: any): QueueItem => ({
      id: `song_${song.id}`,
      title: song.title,
      artist: song.artist || undefined,
      duration: song.duration || undefined,
      filePath: song.filePath,
      source: (song.source as 'local' | 'youtube' | 'url') || 'local',
      sourceUrl: song.sourceUrl || undefined,
    });
    const startIfIdle = async () => {
      const first = bot.status === 'connected' ? bot.queue.next() : null;
      if (!first) return;
      // With its title: it can be one that was already waiting in the queue
      try { await bot.playItem(first); } catch (err: any) { throw new Error(`Voice Play: "${first.title}" cannot be played: ${err.message}`, { cause: err }); }
    };

    const blocklist = await loadBlocklist(this.prisma, bot.currentConfig.serverConfigId);

    const stationId = await idOf(data.radioStationId);
    if (stationId) {
      // Only a station of the bot's own server, like the autoplay picker
      const station = await this.prisma.radioStation.findFirst({ where: { id: stationId, serverConfigId: bot.currentConfig.serverConfigId } });
      if (!station) throw new Error(`Voice Play: radio station ${stationId} not found on the bot's server`);
      blocklist.check(stationFacts(station));
      const item: QueueItem = { id: `radio_${station.id}`, title: station.name, artist: station.genre ?? 'Radio', filePath: '', source: 'radio', streamUrl: station.url };
      if (switchMode) bot.switchSchedule({ station: item });
      else await bot.playStream(item);
      return;
    }

    const playlistId = await idOf(data.playlistId);
    if (playlistId) {
      const playlist = await this.prisma.playlist.findUnique({
        where: { id: playlistId },
        include: { songs: { include: { song: true }, orderBy: { position: 'asc' } } },
      });
      if (!playlist) throw new NothingDone(`Voice Play: playlist ${playlistId} not found, nothing done`);
      const allowed = playlist.songs.filter((ps) => !blocklist.find(songFacts(ps.song)));
      const blocked = playlist.songs.length - allowed.length;
      if (allowed.length === 0 && blocked > 0) blocklist.check(songFacts(playlist.songs[0].song));
      if (blocked > 0) await this.log(ctx, ctx.run.node ?? null, 'warn', `Voice Play: ${blocked} of ${playlist.songs.length} titles of "${playlist.name}" are blocked on this server and were left out`);
      const tracks = allowed.map((ps) => songItem(ps.song));
      if (switchMode) bot.switchSchedule({ tracks });
      else { bot.queue.addMany(tracks); await startIfIdle(); }
      return;
    }

    const songId = await idOf(data.songId);
    const song = songId ? await this.prisma.song.findUnique({ where: { id: songId } }) : null;
    if (!song) throw new NothingDone(`Voice Play: ${songId ? `song ${songId} not found` : 'no song, playlist or radio station chosen'}, nothing done`);
    blocklist.check(songFacts(song));
    if (switchMode) bot.switchSchedule({ tracks: [songItem(song)] });
    else { bot.queue.add(songItem(song)); await startIfIdle(); }
  }

  private async executeVoiceStop(data: any, ctx: ExecutionContext): Promise<void> {
    const mgr = this.getVoiceBotManager();
    const botId = Number.parseInt(await ctx.resolveTemplate(data.botId));
    if (!botId) throw new Error('Voice Stop: botId is required');
    await mgr.stopBot(botId);
  }

  private async executeVoiceJoinChannel(data: any, ctx: ExecutionContext): Promise<void> {
    const mgr = this.getVoiceBotManager();
    const botId = Number.parseInt(await ctx.resolveTemplate(data.botId));
    const channelId = await ctx.resolveTemplate(data.channelId);
    const channelPassword = data.channelPassword ? await ctx.resolveTemplate(data.channelPassword) : undefined;
    if (!botId) throw new Error('Voice Join: botId is required');
    // Reconnect bot with the specified channel as default
    await mgr.stopBot(botId, { rejoin: true });
    const bot = mgr.getBot(botId);
    if (bot) {
      // Update the default channel before restart
      await this.prisma.musicBot.update({ where: { id: botId }, data: { defaultChannel: channelId, channelPassword: channelPassword ?? null } });
      // The start below uses the loaded bot, not the row
      bot.updateConfig({ defaultChannel: channelId || undefined, channelPassword });
    }
    await mgr.startBot(botId);
  }

  private async executeVoiceLeaveChannel(data: any, ctx: ExecutionContext): Promise<void> {
    const mgr = this.getVoiceBotManager();
    const botId = Number.parseInt(await ctx.resolveTemplate(data.botId));
    if (!botId) throw new Error('Voice Leave: botId is required');
    await mgr.stopBot(botId);
  }

  private async executeVoiceVolume(data: any, ctx: ExecutionContext): Promise<void> {
    const botId = Number.parseInt(await ctx.resolveTemplate(data.botId));
    const volume = Number.parseInt(await ctx.resolveTemplate(data.volume));
    if (!botId) throw new Error('Voice Volume: botId is required');
    const bot = this.botFor(botId, 'Voice Volume');
    bot.setVolume(Math.max(0, Math.min(100, volume || 50)));
  }

  private async executeVoicePauseResume(data: any, ctx: ExecutionContext): Promise<void> {
    const botId = Number.parseInt(await ctx.resolveTemplate(data.botId));
    if (!botId) throw new Error('Voice PauseResume: botId is required');
    const bot = this.botFor(botId, 'Voice PauseResume');
    const action = data.action || 'toggle';
    if (action === 'pause') {
      bot.pause();
    } else if (action === 'resume') {
      bot.resume();
    } else {
      // toggle
      if (bot.status === 'paused') bot.resume(); else bot.pause();
    }
  }

  private async executeVoiceSkip(data: any, ctx: ExecutionContext): Promise<void> {
    const botId = Number.parseInt(await ctx.resolveTemplate(data.botId));
    if (!botId) throw new Error('Voice Skip: botId is required');
    const bot = this.botFor(botId, 'Voice Skip');
    if (data.direction === 'previous') {
      bot.previous();
    } else {
      bot.skip();
    }
  }

  private async executeVoiceSeek(data: any, ctx: ExecutionContext): Promise<void> {
    const botId = Number.parseInt(await ctx.resolveTemplate(data.botId));
    const position = Number.parseInt(await ctx.resolveTemplate(data.position));
    if (!botId) throw new Error('Voice Seek: botId is required');
    const bot = this.botFor(botId, 'Voice Seek');
    bot.seek(position || 0);
  }

  private async executeVoiceTts(data: any, ctx: ExecutionContext): Promise<void> {
    // TTS is a placeholder
    await ctx.resolveTemplate(data.text || '');
    throw new NothingDone('Voice TTS: reading text aloud is not implemented yet, nothing done');
  }

  // --- Helpers ---

  private getOutgoingEdges(nodeId: string, flowDef: FlowDefinition, handle?: string): FlowEdge[] {
    return flowDef.edges.filter(e => {
      if (e.source !== nodeId) return false;
      if (handle !== undefined) {
        return e.sourceHandle === handle;
      }
      // The "give me the normal/success edges" call (no handle argument) must
      // never also pick up an 'error' edge - those only fire from the
      // explicit catch branch in the 'action' case, on failure. Every other
      // named handle (true/false/body/after) is always requested by its
      // exact name already, so this exclusion only ever affects 'error'.
      return e.sourceHandle !== 'error';
    });
  }

  private findNode(nodeId: string, flowDef: FlowDefinition): FlowNode | undefined {
    return flowDef.nodes.find(n => n.id === nodeId);
  }

  /** What TeamSpeak refused to a bulk action: one line per run, so that a flow on a short timer does not fill the log. */
  private async warnRefused(ctx: ExecutionContext, what: string, refused: string[]): Promise<void> {
    if (refused.length) await this.log(ctx, null, 'warn', `${what} ${refused[0]}${refused.length > 1 ? ` (and ${refused.length - 1} more)` : ''}`);
  }

  private async log(
    ctx: ExecutionContext,
    node: FlowNode | null,
    level: string,
    message: string,
    data?: any,
  ): Promise<void> {
    if (ctx.trace) return ctx.trace.log(level, message);
    if (ctx.secretValues.size) message = maskValues(message, ctx.secretValues);
    try {
      await this.prisma.botExecutionLog.create({
        data: {
          executionId: ctx.executionId,
          serverConfigId: ctx.configId,
          flowId: ctx.flowId,
          nodeId: node?.id || null,
          nodeName: node?.data?.label || null,
          level,
          message,
          data: data ? JSON.stringify(data) : null,
        },
      });
    } catch {
      // Swallow DB errors during logging to avoid cascading failures
    }
  }

  /** Goes to the sockets of users who may see this flow: admins, and bot operators granted the flow's connection and virtual server. */
  private broadcast(type: string, payload: any, serverConfigId: number, virtualServerId: number): void {
    sendToAudience(this.wss, type, payload, botFlowAudience(serverConfigId, virtualServerId));
  }

  private async executeGenerateCode(data: any, ctx: ExecutionContext): Promise<void> {
    const length = Math.max(1, Math.min(12, Number(data.length) || 5));
    const storeAs = String(data.storeAs || 'code');
    const numericOnly = data.numericOnly !== false;

    let value: string;

    if (numericOnly) {
      const min = Math.pow(10, Math.max(0, length - 1));
      const max = Math.pow(10, length);
      const n = crypto.randomInt(min, max);
      value = String(n);
    } else {
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let out = '';
      for (let i = 0; i < length; i++) {
        out += chars[crypto.randomInt(0, chars.length)];
      }
      value = out;
    }

    ctx.setTemp(storeAs, value);
    await this.log(ctx, null, 'info', `Generated code stored as temp.${storeAs}`);
  }

  // Counts online clients in one step (not a Loop node) specifically so this stays
  // cheap regardless of how many people are online - a Loop-based equivalent would
  // cost 1-2 of the engine's MAX_NODE_VISITS per online client, which on a busy
  // server could exhaust that shared per-execution budget and fail the whole flow.
  private async executeCountOnlineInGroups(data: CountOnlineInGroupsActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const groupIds = await ctx.resolveTemplate(data.groupIds);
    const storeAs = data.storeAs || 'onlineCount';
    // Channels whose clients are not counted (e.g. an AFK channel where a supporter is parked
    // but not actually available) - the Support template's "supporters online" check uses this.
    const excludeChannelIds = data.excludeChannelIds
      ? (await ctx.resolveTemplate(data.excludeChannelIds)).split(',').map((s) => s.trim()).filter(Boolean)
      : [];

    // The dashboard/widget count's rules, with the node's own list (#601).
    const filter = {
      excludedGroups: (data.excludeGroupIds ? await ctx.resolveTemplate(data.excludeGroupIds) : '').split(',').map(Number).filter((id) => id > 0),
      excludeMusicBots: !!data.excludeOwnMusicBots,
    };
    const ownBotUids = filter.excludeMusicBots ? this.getVoiceBotManager().ownIdentityUids() : new Set<string>();

    const clients = await client.executePost(ctx.sid, 'clientlist', {
      '-groups': '', ...(data.skipAway && { '-away': '' }), ...(filter.excludeMusicBots && { '-uid': '' }),
    });
    const list = Array.isArray(clients) ? clients : [];

    // An empty groupIds means "every real user, regardless of group" - e.g.
    // the Welcome Message template's online-user count, which needs the
    // query-client filter below but no group restriction. TeamSpeak's own
    // virtualserver_clientsonline (from `serverinfo`) counts ServerQuery
    // connections too (the bot's own identity, the admin WebUI's connection,
    // SSH) - inflating the number - so it's not used for this.
    let count = 0;
    const names: string[] = [];
    for (const cl of list) {
      if (!isCountedOnline(cl, filter, ownBotUids)) continue; // ServerQuery clients, excluded groups, own music bots
      if (excludeChannelIds.length && excludeChannelIds.includes(String(cl.cid))) continue;
      if (data.skipAway && String(cl.client_away) === '1') continue;
      if (!groupIds || commaListsIntersect(String(cl.client_servergroups || ''), groupIds)) {
        count++;
        names.push(String(cl.client_nickname ?? ''));
      }
    }

    ctx.setTemp(storeAs, count);
    if (data.storeNamesAs) ctx.setTemp(data.storeNamesAs, names.sort((a, b) => a.localeCompare(b)).join('\n'));
    await this.log(ctx, null, 'info', `Counted ${count} online client(s)${groupIds ? ` in group(s) '${groupIds}'` : ' (all real users)'}${excludeChannelIds.length ? `, excluding channel(s) '${excludeChannelIds.join(',')}'` : ''}${filter.excludedGroups.length ? `, excluding group(s) '${filter.excludedGroups.join(',')}'` : ''}${filter.excludeMusicBots ? ', without own music bots' : ''}, stored as temp.${storeAs}`);
  }

  private async executeExclusiveGroups(data: ExclusiveGroupsActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const order = (await ctx.resolveTemplate(data.groupIds)).split(',').map((s) => s.trim()).filter(Boolean);
    if (new Set(order).size < 2) throw new Error('Exclusive Groups: at least two different server groups are needed');
    // cldbid -> the listed groups this client holds, in priority order
    const held = new Map<string, string[]>();
    if (data.onlyTriggeringClient) {
      const cldbid = String(ctx.eventField('client_database_id') ?? '');
      if (!cldbid) throw new NothingDone('Exclusive Groups: the event names no client (client_database_id)');
      const groups = String(ctx.eventData.client_servergroups ?? '').split(',').map((s) => s.trim());
      held.set(cldbid, order.filter((g) => groups.includes(g)));
    } else {
      // servergroupclientlist lists offline members too, which clientlist would miss.
      for (const sgid of order) {
        const rows = await client.executePost(ctx.sid, 'servergroupclientlist', { sgid });
        for (const r of Array.isArray(rows) ? rows : []) {
          const id = String(r.cldbid);
          if (!held.get(id)?.includes(sgid)) held.set(id, [...(held.get(id) ?? []), sgid]);
        }
      }
    }
    let removed = 0;
    let capped = false;
    outer: for (const [cldbid, groups] of held) {
      for (const sgid of groups.slice(1)) {
        if (removed >= EXCLUSIVE_GROUPS_MAX_PER_RUN) { capped = true; break outer; }
        try {
          await client.executePost(ctx.sid, 'servergroupdelclient', { sgid, cldbid });
          removed++;
          await this.log(ctx, null, 'info', `Exclusive Groups: removed group ${sgid} from client ${cldbid} (keeps ${groups[0]})`);
        } catch (err: any) {
          rethrowStop(err);
          await this.log(ctx, null, 'warn', `Exclusive Groups: could not remove group ${sgid} from client ${cldbid}: ${err.message}`);
        }
      }
    }
    if (capped) await this.log(ctx, null, 'warn', `Exclusive Groups: stopped after ${EXCLUSIVE_GROUPS_MAX_PER_RUN} removals; the rest follows on the next run`);
    ctx.setTemp('exclusiveRemoved', removed);
  }

  private async executeServerName(data: ServerNameActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    // Code points, not UTF-16 units, so an emoji is not cut in half.
    const name = [...(await ctx.resolveTemplate(data.name)).trim()].slice(0, SERVER_NAME_MAX).join('');
    if (!name) throw new NothingDone('Set Server Name: the name is empty, nothing changed');
    const current = (await client.execute(ctx.sid, 'serverinfo'))?.[0]?.virtualserver_name;
    // Unchanged names are not written: no edit event, so a flow on "server edited" cannot loop on itself.
    if (current === name) return void (await this.log(ctx, null, 'info', `Set Server Name: already "${name}"`));
    await client.executePost(ctx.sid, 'serveredit', { virtualserver_name: name });
    await this.log(ctx, null, 'info', `Set Server Name: "${current ?? ''}" -> "${name}"`);
  }

  /** Give Rank Time (rank system stage 3): hours for one client; a test only describes it. */
  private async executeRankBonus(data: RankBonusActionData, ctx: ExecutionContext, node: FlowNode): Promise<void> {
    const raw = (await ctx.resolveTemplate(data.clientDbId ?? '')).trim();
    const cldbid = /^\d{1,9}$/.test(raw) ? Number(raw) : 0;
    if (cldbid < 1) throw new Error(`Give Rank Time: "${raw}" is not a client database ID`);
    const hours = Number((await ctx.resolveTemplate(data.hours ?? '')).trim().replace(',', '.'));
    if (!Number.isFinite(hours) || hours === 0 || Math.abs(hours) > RANK_BONUS_HOURS_MAX) throw new Error(`Give Rank Time: hours must be a number other than 0, at most ${RANK_BONUS_HOURS_MAX}`);
    const reason = (await ctx.resolveTemplate(data.reason ?? '')).trim().slice(0, 200);
    if (ctx.trace) return void ctx.trace.effect({ kind: 'rankTime', cldbid: String(cldbid), hours, reason });
    if (!this.rankSystem) throw new Error('Give Rank Time: the rank system is not available');
    const flow = await this.prisma.botFlow.findUnique({ where: { id: ctx.flowId }, select: { name: true } });
    const by = `Flow "${flow?.name ?? '?'}" (#${ctx.flowId})`;
    const r = await this.rankSystem.giveBonus(ctx.configId, ctx.sid, cldbid, hours, reason || (node.data as any)?.label || 'bonus', by);
    const text: Record<typeof r.result, string> = {
      ok: `Give Rank Time: ${r.hours >= 0 ? '+' : ''}${r.hours.toFixed(2)} h for cldbid ${cldbid}`,
      capped: `Give Rank Time: cldbid ${cldbid} got ${r.hours.toFixed(2)} of ${hours} h, the daily bonus limit is reached`,
      off: 'Give Rank Time: the rank system is switched off on this virtual server, nothing given',
      excluded: `Give Rank Time: cldbid ${cldbid} is in an excluded group, nothing given`,
      unknown: `Give Rank Time: cldbid ${cldbid} is not in the client database, nothing given`,
    };
    if (r.result !== 'ok' && r.result !== 'capped') throw new NothingDone(text[r.result]);
    await this.log(ctx, node, r.result === 'ok' ? 'info' : 'warn', text[r.result]);
  }

  private async executeInactiveChannels(data: InactiveChannelsActionData, ctx: ExecutionContext, client: FlowQueryClient, nodeId: string): Promise<void> {
    const ids = async (v?: string) => new Set((v ? await ctx.resolveTemplate(v) : '').split(',').map((s) => s.trim()).filter(Boolean));
    const parents = await ids(data.parentChannelIds);
    const protectedIds = await ids(data.protectedChannelIds);
    if (!parents.size) throw new Error('Inactive Channels: no parent channel set');
    if (!(data.inactiveDays >= 1)) throw new Error('Inactive Channels: at least 1 day is needed');

    const uptime = Number((await client.execute(ctx.sid, 'serverinfo'))?.[0]?.virtualserver_uptime) || 0;
    const channels = await client.execute(ctx.sid, 'channellist', { '-flags': '', '-secondsempty': '' });
    if (!Array.isArray(channels)) return;
    const now = Math.floor(Date.now() / 1000);

    // Last use per channel (unix seconds), kept between runs: seconds_empty restarts at server start.
    const key = `inactiveChannels_${nodeId}`;
    let stored: Record<string, number> = {};
    try { stored = JSON.parse((await ctx.storedVariable(key)) || '{}') ?? {}; } catch { /* start over */ }
    const next: Record<string, number> = {};
    const parentsOfOthers = new Set(channels.map((c: any) => String(c.pid)));
    const due: Array<{ cid: string; name: string; days: number }> = [];
    for (const ch of channels) {
      const cid = String(ch.cid);
      if (!parents.has(String(ch.pid))) continue;
      const empty = Number(ch.seconds_empty);
      if (!Number.isFinite(empty)) continue; // no answer to judge by
      const candidate = now - Math.max(0, empty);
      // In use now (-1), or a real leave since the server started: that is the truth. Otherwise the
      // counter only says "since the server started", so an older stored last use wins.
      const lastUsed = empty < 0 ? now : empty < uptime - RESTART_SLACK_SECONDS ? candidate : Math.min(stored[cid] ?? candidate, candidate);
      next[cid] = lastUsed;
      if (protectedIds.has(cid)) continue;
      if (parentsOfOthers.has(cid)) continue; // deleting it would take its sub-channels along
      const permanent = String(ch.channel_flag_permanent) === '1';
      if (permanent ? !data.includePermanent : String(ch.channel_flag_semi_permanent) !== '1') continue; // temporary ones go by themselves
      const days = (now - lastUsed) / DAY_SECONDS;
      if (days >= data.inactiveDays) due.push({ cid, name: String(ch.channel_name ?? ''), days: Math.floor(days) });
    }
    await ctx.setVariable(key, JSON.stringify(next));

    let deleted = 0;
    for (const ch of due.slice(0, INACTIVE_CLEANUP_MAX_PER_RUN)) {
      const what = `channel ${ch.cid} "${ch.name}", unused for ${ch.days} days`;
      if (data.dryRun) { await this.log(ctx, null, 'info', `Inactive Channels (dry run): would delete ${what}`); continue; }
      try {
        // force 0: TeamSpeak refuses if someone joined since the list was read.
        await client.executePost(ctx.sid, 'channeldelete', { cid: ch.cid, force: 0 });
        deleted++;
        await this.log(ctx, null, 'info', `Inactive Channels: ${ctx.trace ? 'would delete (test run)' : 'deleted'} ${what}`);
      } catch (err: any) {
        rethrowStop(err);
        await this.log(ctx, null, 'warn', `Inactive Channels: could not delete ${what}: ${err.message}`);
      }
    }
    if (due.length > INACTIVE_CLEANUP_MAX_PER_RUN) await this.log(ctx, null, 'warn', `Inactive Channels: ${due.length} channels are due, only ${INACTIVE_CLEANUP_MAX_PER_RUN} per run; the rest follows on the next run`);
    if (!due.length) await this.log(ctx, null, 'info', 'Inactive Channels: no channel is due');
    ctx.setTemp('inactiveChannelsFound', due.length);
    ctx.setTemp('inactiveChannelsDeleted', deleted);
  }

  private async executeInactiveClients(data: InactiveClientsActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    if (!(data.inactiveDays >= 1)) throw new Error('Inactive Clients: at least 1 day is needed');
    const exempt = (data.exemptGroupIds ? await ctx.resolveTemplate(data.exemptGroupIds) : '').split(',').map((s) => s.trim()).filter(Boolean);
    // Members of exempt groups are never touched; a failing lookup ends the run rather than guessing.
    const keep = new Set<string>();
    for (const sgid of exempt) {
      const rows = await client.executePost(ctx.sid, 'servergroupclientlist', { sgid });
      for (const r of Array.isArray(rows) ? rows : []) keep.add(String(r.cldbid));
    }
    const online = await client.execute(ctx.sid, 'clientlist');
    for (const cl of Array.isArray(online) ? online : []) keep.add(String(cl.client_database_id));

    const cutoff = Math.floor(Date.now() / 1000) - data.inactiveDays * DAY_SECONDS;
    const due: Array<{ cldbid: string; name: string; last: number }> = [];
    for (let start = 0; due.length <= INACTIVE_CLEANUP_MAX_PER_RUN; start += CLIENTDBLIST_PAGE) {
      let rows: any;
      try {
        rows = await client.execute(ctx.sid, 'clientdblist', { start, duration: CLIENTDBLIST_PAGE });
      } catch (err: any) {
        // Past the last entry (WebQuery already answers 1281 with no rows; this is for other clients).
        if (start > 0 && (err.code === 1281 || /empty result/i.test(err.message))) break;
        throw err;
      }
      if (!Array.isArray(rows) || !rows.length) break;
      for (const r of rows) {
        const id = String(r.cldbid), last = Number(r.client_lastconnected) || 0;
        if (!last || last >= cutoff || keep.has(id) || r.client_unique_identifier === 'serveradmin') continue;
        due.push({ cldbid: id, name: String(r.client_nickname ?? ''), last });
      }
      if (rows.length < CLIENTDBLIST_PAGE) break;
    }

    let deleted = 0;
    for (const c of due.slice(0, INACTIVE_CLEANUP_MAX_PER_RUN)) {
      const what = `client ${c.cldbid} "${c.name}", last connected ${new Date(c.last * 1000).toISOString().slice(0, 10)}`;
      if (data.dryRun) { await this.log(ctx, null, 'info', `Inactive Clients (dry run): would delete ${what}`); continue; }
      try {
        await client.executePost(ctx.sid, 'clientdbdelete', { cldbid: c.cldbid });
        deleted++;
        await this.log(ctx, null, 'info', `Inactive Clients: ${ctx.trace ? 'would delete (test run)' : 'deleted'} ${what}`);
      } catch (err: any) {
        rethrowStop(err);
        await this.log(ctx, null, 'warn', `Inactive Clients: could not delete ${what}: ${err.message}`);
      }
    }
    if (due.length > INACTIVE_CLEANUP_MAX_PER_RUN) await this.log(ctx, null, 'warn', `Inactive Clients: more than ${INACTIVE_CLEANUP_MAX_PER_RUN} clients are due, only ${INACTIVE_CLEANUP_MAX_PER_RUN} per run; the rest follows on the next run`);
    if (!due.length) await this.log(ctx, null, 'info', 'Inactive Clients: no client is due');
    ctx.setTemp('inactiveClientsDeleted', deleted);
  }

  private async executeChannelPool(data: ChannelPoolActionData, ctx: ExecutionContext, client: FlowQueryClient): Promise<void> {
    const parent = (await ctx.resolveTemplate(data.parentChannelId)).trim();
    const parts = (await ctx.resolveTemplate(data.nameTemplate)).trim().split('{n}');
    if (!parent) throw new Error('Channel Pool: no parent channel set');
    if (parts.length !== 2) throw new Error('Channel Pool: the channel name needs {n} exactly once, e.g. "Talk {n}"');
    const max = Math.min(Math.max(1, data.maxChannels || 10), CHANNEL_POOL_MAX);
    const minFree = Math.min(Math.max(1, data.minFree || 1), max, CHANNEL_POOL_MAX_FREE);
    const nameOf = (n: number) => `${parts[0]}${n}${parts[1]}`;
    if ([...nameOf(max)].length > CHANNEL_NAME_MAX) throw new Error(`Channel Pool: "${nameOf(max)}" is longer than TeamSpeak's ${CHANNEL_NAME_MAX} characters`);
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`^${esc(parts[0])}([1-9]\\d*)${esc(parts[1])}$`);

    // A test creates nothing, so it neither waits for nor holds the lock other channel creates use.
    const test = !!ctx.trace;
    // An earlier Create Channel node of this run may already hold it (waiting for it would never end).
    const release = test || ctx.releaseChannelLock ? undefined : await acquireChannelCreateLock(`${ctx.configId}:${ctx.sid}`);
    let who: any;
    let created = 0;
    try {
      // Read inside the lock: two runs at once (a join and a leave) must not both create the same number.
      who = test ? undefined : (await client.execute(ctx.sid, 'whoami'))?.[0];
      const channels = await client.execute(ctx.sid, 'channellist');
      const pool = new Map<number, { cid: string; clients: number }>();
      for (const ch of Array.isArray(channels) ? channels : []) {
        if (String(ch.pid) !== parent) continue;
        const m = pattern.exec(String(ch.channel_name ?? ''));
        if (!m) continue;
        const cid = String(ch.cid);
        // The flow's own query client sitting in it does not make a channel busy.
        const own = who && String(who.client_channel_id) === cid ? 1 : 0;
        pool.set(Number(m[1]), { cid, clients: Math.max(0, (Number.parseInt(ch.total_clients) || 0) - own) });
      }
      let free = [...pool.values()].filter((c) => c.clients === 0).length;

      while (free < minFree && pool.size < max) {
        let n = 1;
        while (pool.has(n)) n++;
        const before = [...pool.keys()].filter((k) => k < n).sort((a, b) => b - a)[0];
        const params: Record<string, string> = {
          channel_name: nameOf(n), cpid: parent,
          ...(data.channelKind === 'permanent' ? { channel_flag_permanent: '1' } : { channel_flag_semi_permanent: '1' }),
          // Sorted by number: after the next lower one, or first below the parent.
          channel_order: before !== undefined ? pool.get(before)!.cid : '0',
          ...((data.maxClients ?? 0) > 0 && { channel_maxclients: String(data.maxClients), channel_flag_maxclients_unlimited: '0' }),
        };
        const result = await client.executePost(ctx.sid, 'channelcreate', params);
        pool.set(n, { cid: String(result?.[0]?.cid ?? ''), clients: 0 });
        free++;
        created++;
        await this.log(ctx, null, 'info', `Channel Pool: created "${nameOf(n)}"`);
      }
      if (free < minFree) await this.log(ctx, null, 'warn', `Channel Pool: all ${max} channels are in use; no more are created`);

      let deleted = 0;
      if (data.removeExtra) {
        const empty = [...pool.entries()].filter(([, c]) => c.clients === 0).sort((a, b) => b[0] - a[0]);
        for (const [n, c] of empty) {
          if (free <= minFree) break;
          try {
            // force 0: TeamSpeak refuses if someone joined since the list was read.
            await client.executePost(ctx.sid, 'channeldelete', { cid: c.cid, force: 0 });
            free--;
            deleted++;
            await this.log(ctx, null, 'info', `Channel Pool: removed empty "${nameOf(n)}"`);
          } catch (err: any) {
            rethrowStop(err);
            await this.log(ctx, null, 'warn', `Channel Pool: could not remove "${nameOf(n)}": ${err.message}`);
          }
        }
      }
      ctx.setTemp('poolFree', free);
      ctx.setTemp('poolChannels', pool.size - deleted);
    } finally {
      if (!test) {
        // TeamSpeak may put the creating query client into the new channel; it goes back at once.
        if (created && who?.client_id) {
          try {
            const direct = client.raw ?? client; // also after a cancel
            const now = (await direct.execute(ctx.sid, 'whoami'))?.[0]?.client_channel_id;
            if (String(now) !== String(who.client_channel_id)) await clientMoveTolerating770(direct, ctx.sid, String(who.client_id), String(who.client_channel_id));
          } catch (err: any) {
            await this.log(ctx, null, 'warn', `Channel Pool: could not move the query client back: ${err.message}`);
          }
        }
        release?.();
      }
    }
  }

  // Backs a persistent, JSON-array-shaped BotVariable (e.g. an "ignore list" clients
  // opt into/out of via a chat command) - a plain Set Variable node only supports
  // set/increment/append on a single string, not adding/removing one entry from a list.
  private async executeListMembership(data: ListMembershipActionData, ctx: ExecutionContext): Promise<void> {
    if (!data.listName) throw new Error('List Membership: a list name is required');
    const value = await ctx.resolveTemplate(data.value);

    const scope = data.scope === 'global' ? 'global' : 'flow';
    await ctx.updateVariable(data.listName, (raw, type) => {
      let items: string[];
      if (type === 'list') {
        items = storedList(data.listName, raw);
      } else if (type !== 'text') {
        throw new VariableTypeError(`Variable '${data.listName}' is ${type}: List Membership needs a list`);
      } else {
        try {
          const parsed = raw ? JSON.parse(raw) : [];
          items = Array.isArray(parsed) ? parsed.map(String) : [];
        } catch {
          items = [];
        }
      }
      if (data.operation === 'add') {
        if (!items.includes(value)) items.push(value);
      } else {
        items = items.filter((v) => v !== value);
      }
      return JSON.stringify(items);
    }, scope);
    const list = scope === 'global' ? `global.${data.listName}` : data.listName;
    await this.log(ctx, null, 'info', `${data.operation === 'add' ? 'Added to' : 'Removed from'} list '${list}': ${value}`);
  }

}
