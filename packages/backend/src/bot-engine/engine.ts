import type { PrismaClient } from '../generated/prisma/client.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { EventBridge } from './event-bridge.js';
import { FlowRunner, FLOW_OFF_WHILE_WAITING, SERVER_SWITCHED_OFF, type Rerun } from './flow-runner.js';
import type { Express, Request, Response } from 'express';
import type { WebSocketServer } from 'ws';
import cron, { type ScheduledTask } from 'node-cron';
import type {
  FlowDefinition, FlowNode,
  EventTriggerData, CronTriggerData, WebhookTriggerData, CommandTriggerData,
  AnimatedChannelActionData, TriggerNodeData, FlowTestReport, SubflowStartNodeData, ApprovalOutcome, SystemSshRow,
} from '@ts6/common';
import { asVariableType, FLOW_TEST_MAX_FRAMES, normalizeVariableValue } from '@ts6/common';
import { AnimationManager } from './animation-manager.js';
import { normalizeFlowData } from './normalize-flow.js';
import type { RankSystemService } from '../utils/rank-system.js';
import { eventFilterMismatch, matchCommand, supportQueueMismatch, webhookEventData, webhookSecretFrom, webhookSecretMatches, webhookSignatureCheck } from './trigger-match.js';
import { firstUseOfSignature, releaseSignature } from './signature-replay.js';
import { webhookSettings } from '../utils/webhook-settings.js';
import { noteQuerySecretUse, startQuerySecretFlusher, stopQuerySecretFlusher } from '../utils/webhook-query-secret.js';
import { onSupportCaseTaken } from '../utils/support-queue.js';
import { RecordingWatcher, recordingExclusion, type RecordingChange } from './recording-watcher.js';
import { AppError, TSApiError } from '../middleware/error-handler.js';
import { animationConfig, animationFrames } from './animation-manager.js';
import { instanceAudience, sendToAudience } from '../utils/ws-audience.js';
import { BOT_LOG_DEFAULTS, getBotLogSettings } from '../utils/bot-log-settings.js';

interface LoadedFlow {
  id: number;
  name: string;
  serverConfigId: number;
  virtualServerId: number;
  flowData: FlowDefinition;
  triggerNodes: FlowNode[];
  strictVariables: boolean;
}

interface CronEntry {
  flowId: number;
  nodeId: string;
  task: ScheduledTask;
}

interface WebhookEntry {
  flowId: number;
  nodeId: string;
  path: string;
  method: string;
  secret?: string;
  requireSignature: boolean;
}

/** Dropped triggers of one flow and trigger type inside this window share one 'dropped' execution row. */
const DROP_WINDOW_MS = 60_000;

/** How long a shutdown waits for executions busy with a node; well inside Docker's 10 s before it kills the process. */
const SHUTDOWN_GRACE_MS = 5_000;

/** How often pending approvals are checked for their expiry (#49); an expiry is at most this late. */
const APPROVAL_TICK_MS = 15_000;

/** The executions "Run again" is for (#701): those that did not get to their end. */
const RERUNNABLE_STATUSES = ['failed', 'cancelled', 'interrupted'];
/** TeamSpeak's "invalid clientID": nobody online has that id. */
const TS_NO_SUCH_CLIENT = 512;

interface DropWindow {
  count: number;
  executionId: Promise<number | null>;
  timer: NodeJS.Timeout;
}

export class BotEngine {
  private flows: Map<number, LoadedFlow> = new Map();
  private eventBridge: EventBridge;
  private flowRunner: FlowRunner;
  private animationManager: AnimationManager;
  private recordingWatcher: RecordingWatcher;
  private cronJobs: CronEntry[] = [];
  private webhookEntries: WebhookEntry[] = [];
  private executionCounts: Map<number, number> = new Map();
  private dropWindows: Map<string, DropWindow> = new Map();
  private maxConcurrentPerFlow: number = BOT_LOG_DEFAULTS.maxConcurrentPerFlow;
  private running: boolean = false;
  /** The backend is shutting down: stop() was called, nothing starts any more. */
  private stopped = false;
  private approvalTimer?: NodeJS.Timeout;
  /** Flows being loaded again right now, see whileReloading. */
  private reloading: Map<number, Promise<void>> = new Map();

  constructor(
    private prisma: PrismaClient,
    private connectionPool: ConnectionPool,
    private wss: WebSocketServer,
    private app: Express,
  ) {
    this.eventBridge = new EventBridge(prisma);
    this.flowRunner = new FlowRunner(prisma, connectionPool, wss, (flowId) => this.flows.get(flowId));
    this.animationManager = new AnimationManager();
    this.recordingWatcher = new RecordingWatcher((configId) => connectionPool.tryGetClient(configId), this.onRecordingChange.bind(this));
  }

  setVoiceBotManager(manager: any): void {
    this.flowRunner.setVoiceBotManager(manager);
  }

  /** The Give Rank Time node gives its hours through the rank system (stage 3). */
  setRankSystem(ranks: RankSystemService): void {
    this.flowRunner.setRankSystem(ranks);
  }

  getEventBridge(): EventBridge {
    return this.eventBridge;
  }

  /**
   * Reconnect SSH (base event registration + command listeners) for a server
   * config using its current DB credentials. connectServer()/
   * connectCommandListener() no-op while a connection already exists, so
   * editing SSH credentials on an already-connected server had no effect
   * until that connection eventually died on its own - this forces it.
   */
  async refreshServerConnections(configId: number): Promise<void> {
    await this.eventBridge.disconnectAllForConfig(configId);
    this.setupSshConnections();
  }

  /**
   * Stops everything the engine runs for one server connection - its flows, cron
   * jobs, webhooks, animations and every SSH session (event listeners and command
   * listeners) - without touching the database. For a connection that was deleted
   * or disabled; works from what is in memory, so it is safe after the rows are gone.
   */
  async stopServer(configId: number): Promise<void> {
    const ids = this.dropServerFlows(configId);
    for (const id of ids) await this.flowRunner.cancelFlow(id, SERVER_SWITCHED_OFF);
    // Also catches sessions opened by something other than a loaded flow (e.g. on-demand command execution).
    await this.eventBridge.disconnectAllForConfig(configId);
  }

  /** dropFlow for every flow of a connection; returns their ids. */
  private dropServerFlows(configId: number): number[] {
    const ids = [...this.flows.values()].filter((f) => f.serverConfigId === configId).map((f) => f.id);
    for (const id of ids) this.dropFlow(id);
    return ids;
  }

  /** Starts, from the database, every flow that is enabled for a connection - after the connection was enabled again. */
  async startServer(configId: number): Promise<void> {
    const server = await this.prisma.tsServerConfig.findUnique({ where: { id: configId }, select: { enabled: true } });
    if (!server?.enabled) return;
    const flows = await this.prisma.botFlow.findMany({ where: { serverConfigId: configId, enabled: true }, select: { id: true } });
    for (const { id } of flows) await this.enableFlow(id);
  }

  async reloadServer(configId: number): Promise<void> {
    const server = await this.prisma.tsServerConfig.findUnique({ where: { id: configId }, select: { enabled: true } });
    if (!server?.enabled) return this.stopServer(configId);
    const ids = this.dropServerFlows(configId);
    await this.whileReloading(ids, async () => {
      await this.eventBridge.disconnectAllForConfig(configId);
      await this.startServer(configId);
    });
    for (const id of ids) if (!this.flows.has(id)) await this.flowRunner.cancelFlow(id);
  }

  /** For the moment a flow is not loaded although it is on: who needs it then waits for this, instead of taking it for switched off. */
  private async whileReloading(flowIds: number[], work: () => Promise<void>): Promise<void> {
    const done = work();
    const settled = done.catch(() => { /* thrown below */ });
    for (const id of flowIds) this.reloading.set(id, settled);
    try {
      await done;
    } finally {
      for (const id of flowIds) if (this.reloading.get(id) === settled) this.reloading.delete(id);
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    startQuerySecretFlusher(this.prisma);

    // Always register event listener (even if no flows yet — flows can be enabled later)
    this.eventBridge.on('tsEvent', this.onTsEvent.bind(this));
    // Support queue events come from the queue job and the web take, not from SSH.
    onSupportCaseTaken(this.onSupportCaseTaken.bind(this));

    const botLogSettings = await getBotLogSettings(this.prisma);
    this.maxConcurrentPerFlow = botLogSettings.maxConcurrentPerFlow;
    this.setMaxRuntimeMinutes(botLogSettings.maxRuntimeMinutes);
    this.recordingWatcher.setIntervalSeconds(botLogSettings.recordingPollSeconds);
    await this.loadFlows();
    this.syncRecordingWatches();

    if (this.flows.size === 0) {
      console.log('[BotEngine] No enabled flows found, engine idle (will activate when flows are enabled)');
      this.running = true;
      return;
    }

    // Setup SSH connections for all unique server+vserver pairs (non-blocking)
    this.setupSshConnections();

    // Setup cron jobs
    this.setupCronJobs();

    // Build webhook registry
    this.buildWebhookRegistry();

    // Start animations for all loaded flows
    for (const flow of this.flows.values()) {
      this.startAnimationsForFlow(flow.id, flow.serverConfigId, flow.virtualServerId);
    }

    this.running = true;

    const sshCount = this.eventBridge.getConnectedKeys().length;
    console.log(`[BotEngine] Started with ${this.flows.size} flow(s), ${sshCount} SSH connection(s), ${this.cronJobs.length} cron job(s), ${this.webhookEntries.length} webhook(s)`);

    this.broadcast('bot:engine:started', { flowCount: this.flows.size });
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** The virtual server of every loaded flow, for the system page. */
  flowServers(): { configId: number; sid: number }[] {
    return [...this.flows.values()].map((f) => ({ configId: f.serverConfigId, sid: f.virtualServerId }));
  }

  /** The SSH event sessions of every virtual server that has a loaded flow, for the system page. */
  sshStatus(): { configId: number; sid: number; flows: SystemSshRow['flows'] }[] {
    const rows = new Map<string, { configId: number; sid: number; flows: SystemSshRow['flows'] }>();
    for (const { serverConfigId: configId, virtualServerId: sid } of this.flows.values()) {
      if (rows.has(`${configId}:${sid}`)) continue;
      const { total, connected } = this.eventBridge.commandListenerCount(configId, sid);
      const session = this.needsSsh(configId, sid) || this.eventBridge.isConnected(configId, sid) ? this.eventBridge.sessionStatus(configId, sid) : { state: 'unused' as const };
      rows.set(`${configId}:${sid}`, { configId, sid, flows: { ...session, commandListeners: total, commandListenersConnected: connected } });
    }
    return [...rows.values()];
  }

  /** Whether a loaded flow of this virtual server waits for an event or a chat command. */
  private needsSsh(configId: number, sid: number): boolean {
    return [...this.flows.values()].some((f) => f.serverConfigId === configId && f.virtualServerId === sid
      && f.triggerNodes.some((n) => ['event', 'command'].includes((n.data as TriggerNodeData).triggerType)));
  }

  async stop(): Promise<void> {
    this.running = false;
    this.stopped = true;
    clearInterval(this.approvalTimer);
    this.approvalTimer = undefined;
    this.animationManager.stopAll();
    this.recordingWatcher.stopAll();
    this.teardownCronJobs();
    this.webhookEntries = [];
    this.eventBridge.removeAllListeners('tsEvent');
    this.flows.clear();
    await Promise.all([...this.dropWindows.keys()].map(key => this.closeDropWindow(key)));
  }

  setMaxConcurrentPerFlow(limit: number): void {
    this.maxConcurrentPerFlow = limit;
  }

  /** Longest total runtime of one execution; 0 = no limit. Applies to running executions at their next node. */
  setMaxRuntimeMinutes(minutes: number): void {
    this.flowRunner.maxRuntimeMs = minutes * 60_000;
  }

  /** How often the recording triggers read the client list. */
  setRecordingPollSeconds(seconds: number): void {
    this.recordingWatcher.setIntervalSeconds(seconds);
  }

  async enableFlow(flowId: number): Promise<void> {
    console.log(`[BotEngine] Enabling flow ${flowId}...`);
    const dbFlow = await this.prisma.botFlow.findUnique({ where: { id: flowId }, include: { serverConfig: { select: { enabled: true } } } });
    if (!dbFlow || !dbFlow.enabled) {
      console.log(`[BotEngine] Flow ${flowId} not found or not enabled in DB`);
      return;
    }
    if (!dbFlow.serverConfig.enabled) {
      // It starts by itself when the connection is enabled (see startServer); until then there is no query client for it to act with.
      console.log(`[BotEngine] Flow ${flowId} ('${dbFlow.name}') waits: its server connection is disabled`);
      return;
    }

    try {
      const raw = JSON.parse(dbFlow.flowData);
      const flowData = normalizeFlowData(raw);
      const triggerNodes = flowData.nodes.filter(n => n.type === 'trigger');

      const hasAnimations = flowData.nodes.some(n => n.type === 'action' && (n.data as any).actionType === 'animatedChannel');
      console.log(`[BotEngine] Flow ${flowId} ('${dbFlow.name}'): ${triggerNodes.length} trigger(s), ${flowData.nodes.length} node(s), ${flowData.edges.length} edge(s)${hasAnimations ? ', has animations' : ''}`);

      if (triggerNodes.length === 0 && !hasAnimations) {
        console.warn(`[BotEngine] Flow ${flowId} has no trigger nodes and no animations — nothing to activate`);
      }

      for (const t of triggerNodes) {
        const td = t.data as any;
        console.log(`[BotEngine]   Trigger: type=${td.triggerType}, ${td.triggerType === 'event' ? `event=${td.eventName}` : td.triggerType === 'cron' ? `cron=${td.cronExpression}` : td.triggerType === 'command' ? `cmd=${td.commandPrefix}${td.commandName}` : td.triggerType === 'support' ? `support=${td.supportEvent} queue=${td.queueId || 'any'}` : td.triggerType === 'recording' ? `recording=${td.recordingEvent}` : `webhook=${td.webhookPath}`}`);
      }

      const wasLoaded = this.flows.has(flowId);
      this.flows.set(flowId, {
        id: dbFlow.id,
        name: dbFlow.name,
        serverConfigId: dbFlow.serverConfigId,
        virtualServerId: dbFlow.virtualServerId,
        flowData,
        triggerNodes,
        strictVariables: dbFlow.strictVariables,
      });

      this.syncRecordingWatches();
      // A watch that already runs has seen its recordings start; a newly enabled flow still gets them once (his decision 4).
      for (const data of (wasLoaded ? null : this.recordingWatcher.recording(dbFlow.serverConfigId, dbFlow.virtualServerId)) ?? []) {
        this.fireRecording(this.flows.get(flowId)!, { kind: 'started', data });
      }

      // Ensure SSH connection exists for event/command triggers
      const hasEventTrigger = triggerNodes.some(t => {
        const td = t.data as any;
        return td.triggerType === 'event' || td.triggerType === 'command';
      });

      if (hasEventTrigger) {
        console.log(`[BotEngine] Flow needs SSH — connecting to server ${dbFlow.serverConfigId}, sid=${dbFlow.virtualServerId}...`);
        if (!this.eventBridge.isConnected(dbFlow.serverConfigId, dbFlow.virtualServerId)) {
          // Non-blocking: SSH connects in background, events will flow once connected
          this.eventBridge.connectServer(dbFlow.serverConfigId, dbFlow.virtualServerId).catch(err => {
            console.error(`[BotEngine] SSH connection failed for ${dbFlow.serverConfigId}:${dbFlow.virtualServerId}: ${err.message}`);
          });
        } else {
          console.log(`[BotEngine] SSH already connected for ${dbFlow.serverConfigId}:${dbFlow.virtualServerId}`);
        }
        // NEW: start/stop per-channel command listeners for this pair
        this.syncCommandListenersForPair(dbFlow.serverConfigId, dbFlow.virtualServerId);
      }

      // Setup cron jobs for this flow
      this.setupCronJobsForFlow(flowId);

      // Add webhook entries for this flow
      this.buildWebhookRegistryForFlow(flowId);

      // Start animations for any animatedChannel action nodes
      this.startAnimationsForFlow(flowId, dbFlow.serverConfigId, dbFlow.virtualServerId);

      console.log(`[BotEngine] Flow ${flowId} ('${dbFlow.name}') enabled successfully`);
    } catch (err: any) {
      console.error(`[BotEngine] Failed to enable flow ${flowId}: ${err.message}`);
    }
  }

  /** A flow was switched off or deleted: nothing starts it any more, and what still runs of it is cancelled before its next node (#701). */
  async disableFlow(flowId: number): Promise<void> {
    this.dropFlow(flowId);
    // Before the SSH sessions are closed, which takes up to a few seconds.
    await this.flowRunner.cancelFlow(flowId);
    await this.cleanupUnusedSshConnections();
    console.log(`[BotEngine] Flow ${flowId} disabled`);
  }

  /** Nothing starts the flow from here on. Its executions and the SSH sessions are the caller's business. */
  private dropFlow(flowId: number): void {
    this.animationManager.stopAnimation(flowId);
    this.teardownCronJobs(flowId);
    this.webhookEntries = this.webhookEntries.filter(w => w.flowId !== flowId);
    this.flows.delete(flowId);
    this.syncRecordingWatches();
    // executionCounts stays: executions still running count against the limit when the flow is
    // loaded again; the entry goes once they are done.
  }

  /** Loads a flow that is switched on again after a save. Its executions go on - unless the flow does not come back. */
  async reloadFlow(flowId: number): Promise<void> {
    await this.reloading.get(flowId);
    if (!this.flows.has(flowId)) return;
    await this.whileReloading([flowId], async () => {
      this.dropFlow(flowId);
      await this.cleanupUnusedSshConnections();
      await this.enableFlow(flowId);
    });
    if (!this.flows.has(flowId)) await this.flowRunner.cancelFlow(flowId);
  }

  async handleWebhookRequest(req: Request, res: Response): Promise<void> {
    // Express 5 / path-to-regexp v8's named wildcard (*path) yields an array
    // of matched segments, not a single string like the old :path(*) did.
    const pathParam = req.params.path;
    const webhookPath = Array.isArray(pathParam) ? pathParam.join('/') : String(pathParam || '');
    const method = req.method.toUpperCase();
    const { secret: providedSecret, viaQuery } = webhookSecretFrom(
      req.headers['x-webhook-secret'], req.query.secret, webhookSettings().allowQuerySecret,
    );

    const matching = this.webhookEntries.filter(w =>
      w.path === webhookPath && (w.method === method || w.method === 'ANY')
    );

    // H6: Return same 404 for not-found and invalid-secret (prevent enumeration)
    const notFound = () => {
      // During a shutdown no webhook is known any more: a 404 would look like a wrong address.
      if (this.stopped) res.status(503).set('Retry-After', '30').json({ error: 'The backend is shutting down' });
      else res.status(404).json({ error: 'Not found' });
    };
    if (matching.length === 0) {
      notFound();
      return;
    }

    const count = { triggered: 0, dropped: 0, failed: 0 };
    // A call carrying a signature is judged by it alone; the bare secret only counts without one,
    // and not on a trigger that requires signing.
    const signature = req.headers['x-webhook-signature'];
    const signed = signature !== undefined;
    const now = Date.now();
    for (const wh of matching) {
      // Nothing ran for this trigger: the caller may send the same call again.
      const release = async () => { if (signed) await releaseSignature(this.prisma, wh.flowId, wh.nodeId, String(signature)); };
      try {
        if (signed) {
          const result = webhookSignatureCheck(wh.secret ?? '', req.headers['x-webhook-timestamp'], signature, (req as any).rawBody ?? Buffer.alloc(0), now);
          // Only a call that knows the secret gets here, so naming the cause helps the admin and nobody else.
          if (result === 'stale') console.warn(`[BotEngine] Webhook '${webhookPath}': signed call refused, its timestamp is more than 5 minutes off the server clock`);
          if (result !== 'ok') continue;
          if (!(await firstUseOfSignature(this.prisma, wh.flowId, wh.nodeId, String(signature), now))) {
            console.warn(`[BotEngine] Webhook '${webhookPath}': signed call refused, the same signature was used before`);
            continue;
          }
        } else {
          // H6: mandatory secret (none configured never matches), compared in constant time
          if (wh.requireSignature || !webhookSecretMatches(wh.secret ?? '', providedSecret)) continue;
        }

        const flow = this.flows.get(wh.flowId);
        if (!flow) {
          await release();
          continue;
        }
        if (!signed && viaQuery) noteQuerySecretUse(flow.id);

        const webhookData = webhookEventData(webhookPath, method, req.body, req.query as Record<string, unknown>);

        // Counted only once it is in the database: what the caller is told to have started survives a crash.
        const stored = this.executeFlow(flow, wh.nodeId, 'webhook', webhookData);
        if (stored) await stored;
        else await release();
        count[stored ? 'triggered' : 'dropped']++;
      } catch (err: any) {
        console.error(`[BotEngine] Webhook '${webhookPath}': the call could not be recorded, flow ${wh.flowId} did not run: ${err.message}`);
        count.failed++;
        await release().catch(() => { /* the database takes nothing right now */ });
      }
    }
    const { triggered, dropped, failed } = count;

    if (triggered === 0 && failed > 0) {
      res.status(503).set('Retry-After', '5').json({ error: 'The call could not be recorded, nothing ran' });
      return;
    }

    // Same response regardless of reason (not found / wrong secret)
    if (triggered === 0 && dropped === 0) {
      notFound();
      return;
    }

    // Only reached with a valid secret, so a 429 tells nothing to someone guessing paths.
    if (triggered === 0) {
      res.status(429).set('Retry-After', '5').json({ triggered, dropped });
      return;
    }

    res.json({ triggered, dropped, ...(failed > 0 && { failed }) });
  }

  getFlow(flowId: number): LoadedFlow | undefined {
    return this.flows.get(flowId);
  }

  /**
   * A flow test (FlowRunner.test) of one trigger with sample data, on the given (possibly unsaved,
   * possibly disabled) flow. The sample goes through the same trigger checks and enrichment a live
   * event gets; one this trigger would ignore is reported as 'notTriggered' and runs nothing.
   * For a webhook trigger the sample's `body` and `query` are JSON text, `method` the HTTP method.
   * `triggerNodeId` may be left out when the flow has one trigger.
   */
  async testFlow(
    flow: { id: number; name: string; serverConfigId: number; virtualServerId: number; kind?: string; strictVariables?: boolean },
    rawFlowData: unknown, triggerNodeId: string | undefined, sample: Record<string, string>,
    /** Condition node id -> true/false, switch node id -> 'case_N'/'else': the branch it takes in this test, whatever its expressions say. */
    forceBranches: Record<string, boolean | string> = {},
  ): Promise<FlowTestReport> {
    let flowData: FlowDefinition;
    try {
      flowData = normalizeFlowData(rawFlowData);
    } catch {
      throw new AppError(400, 'The flow could not be read');
    }
    // A subflow runs from its Start node; the sample is its parameters, checked like a call checks them.
    if (flow.kind === 'subflow') {
      const start = flowData.nodes.find((n) => n.type === 'subflowStart');
      if (!start) throw new AppError(400, 'The subflow has no Start node');
      const params: Record<string, string> = {};
      for (const p of (start.data as SubflowStartNodeData).params ?? []) {
        const checked = normalizeVariableValue(sample[p.name] ?? '', asVariableType(p.type));
        if (!checked.ok) throw new AppError(400, `Parameter '${p.name}': ${checked.error}`, p.name, 'SUBFLOW_PARAM');
        params[p.name] = checked.value;
      }
      const { id, name, serverConfigId, virtualServerId, strictVariables } = flow;
      return this.flowRunner.test({ id, name, serverConfigId, virtualServerId, flowData, strictVariables }, start.id, 'subflow', params, undefined, new Map(Object.entries(forceBranches)));
    }
    const triggers = flowData.nodes.filter((n) => n.type === 'trigger');
    const trigger = triggerNodeId !== undefined ? triggers.find((n) => n.id === triggerNodeId) : triggers.length === 1 ? triggers[0] : undefined;
    if (!trigger) throw new AppError(400, triggers.length ? 'Choose one of the flow\'s triggers (triggerNodeId)' : 'The flow has no trigger');

    const td = trigger.data as TriggerNodeData;
    // Shown with every answer: they run on their own timer, whichever trigger is tested.
    const animations = flowData.nodes
      .filter((n) => n.type === 'action' && (n.data as any).actionType === 'animatedChannel')
      .map((n) => {
        const config = animationConfig(n.data as AnimatedChannelActionData);
        return { nodeId: n.id, label: n.data.label ?? '', channelId: config.channelId, intervalSeconds: config.intervalSeconds, frames: animationFrames(config).slice(0, FLOW_TEST_MAX_FRAMES) };
      });
    const filters = td.triggerType === 'event'
      ? Object.entries(td.filters || {}).map(([key, expected]) => ({ key, expected, actual: sample[key] ?? null, ok: sample[key] === expected }))
      : undefined;
    const notTriggered = (mismatch: FlowTestReport['mismatch']): FlowTestReport => ({
      status: 'notTriggered', triggerNodeId: trigger.id, triggerType: td.triggerType, mismatch, filters, eventData: sample, steps: [], variables: [], temp: [], reads: 0, animations,
    });
    let data = sample;
    if (td.triggerType === 'event') {
      const mismatch = eventFilterMismatch(td, sample);
      if (mismatch) return notTriggered(mismatch);
    } else if (td.triggerType === 'command') {
      // The test stands in for the chat a channel-bound command listens to.
      const match = matchCommand(td, td.channelId ? { __cmd_listener_channel_id: String(td.channelId), ...sample } : sample);
      if ('mismatch' in match) return notTriggered(match.mismatch);
      data = match.data;
    } else if (td.triggerType === 'webhook') {
      const method = (sample.method || (td.method as string) || 'POST').toUpperCase();
      let body: unknown, query: Record<string, unknown>;
      try {
        body = JSON.parse(sample.body || '{}');
        query = JSON.parse(sample.query || '{}');
      } catch {
        throw new AppError(400, 'The sample body and query must be JSON');
      }
      data = webhookEventData(td.webhookPath, method === 'ANY' ? 'POST' : method, body, query);
    } else if (td.triggerType === 'support') {
      const mismatch = supportQueueMismatch(td, sample);
      if (mismatch) return notTriggered(mismatch);
    } else if (td.triggerType === 'recording') {
      const mismatch = recordingExclusion(td, sample);
      if (mismatch) return notTriggered(mismatch);
    } else {
      data = {};
    }
    const { id, name, serverConfigId, virtualServerId, strictVariables } = flow;
    const report = await this.flowRunner.test({ id, name, serverConfigId, virtualServerId, flowData, strictVariables }, trigger.id, td.triggerType, data, (td as any).timezone, new Map(Object.entries(forceBranches)));
    return { ...report, filters, animations };
  }

  async destroy(): Promise<void> {
    await this.stop();
    await this.flowRunner.shutdown(SHUTDOWN_GRACE_MS);
    await this.eventBridge.destroy();
    await stopQuerySecretFlusher(this.prisma);
    this.broadcast('bot:engine:stopped', {});
  }

  // --- Private Methods ---

  private async loadFlows(): Promise<void> {
    // A disabled connection has no query client to act with, so its flows stay idle until it is enabled again (see startServer).
    const dbFlows = await this.prisma.botFlow.findMany({ where: { enabled: true, serverConfig: { enabled: true } } });

    for (const dbFlow of dbFlows) {
      try {
        const raw = JSON.parse(dbFlow.flowData);
        const flowData = normalizeFlowData(raw);
        const triggerNodes = flowData.nodes.filter(n => n.type === 'trigger');
        const hasAnimations = flowData.nodes.some(n => n.type === 'action' && (n.data as any).actionType === 'animatedChannel');

        if (triggerNodes.length === 0 && !hasAnimations) {
          console.warn(`[BotEngine] Flow ${dbFlow.id} ('${dbFlow.name}') has no trigger nodes and no animations, skipping`);
          continue;
        }

        this.flows.set(dbFlow.id, {
          id: dbFlow.id,
          name: dbFlow.name,
          serverConfigId: dbFlow.serverConfigId,
          virtualServerId: dbFlow.virtualServerId,
          flowData,
          triggerNodes,
          strictVariables: dbFlow.strictVariables,
        });
      } catch (err: any) {
        console.error(`[BotEngine] Failed to parse flow ${dbFlow.id}: ${err.message}`);
      }
    }
  }

  private setupSshConnections(): void {
    const serverPairs = new Set<string>();
    for (const flow of this.flows.values()) {
      serverPairs.add(`${flow.serverConfigId}:${flow.virtualServerId}`);
    }

    for (const pair of serverPairs) {
      const [configId, sid] = pair.split(':').map(Number);
      // Non-blocking: don't await SSH connections during startup
      this.eventBridge.connectServer(configId, sid).catch(err => {
        console.error(`[BotEngine] SSH connection failed for ${pair}: ${err.message}`);
      });
      this.syncCommandListenersForPair(configId, sid);
    }
  }

  private async cleanupUnusedSshConnections(): Promise<void> {
    const neededPairs = new Set<string>();
    for (const flow of this.flows.values()) {
      neededPairs.add(`${flow.serverConfigId}:${flow.virtualServerId}`);
    }

    // 1) cleanup unused ssh connections
    for (const key of this.eventBridge.getConnectedKeys()) {
      if (!neededPairs.has(key)) {
        const [configId, sid] = key.split(':').map(Number);
        await this.eventBridge.disconnectServer(configId, sid);
      }
    }

    // 2) sync command listeners per pair
    for (const pair of neededPairs) {
      const [configId, sid] = pair.split(':').map(Number);
      this.syncCommandListenersForPair(configId, sid);
    }

    // 3) delete command listener for unused pairs
    for (const cmdKey of this.eventBridge.getCommandListenerKeys()) {
      // expected: `${configId}:${sid}:cmd:${channelId}`
      const m = cmdKey.match(/^(\d+):(\d+):cmd:(\d+)$/);
      if (!m) continue;

      const configId = Number(m[1]);
      const sid = Number(m[2]);
      const channelId = Number(m[3]);

      const pairKey = `${configId}:${sid}`;
      if (!neededPairs.has(pairKey)) {
        await this.eventBridge.disconnectCommandListener(configId, sid, channelId);
      }
    }
  }

  private onTsEvent(configId: number, sid: number, eventName: string, data: Record<string, string>): void {
    console.log(`[BotEngine] TS Event received: ${eventName} from ${configId}:${sid}`, JSON.stringify(data).substring(0, 200));
    for (const flow of this.flows.values()) {
      if (flow.serverConfigId !== configId || flow.virtualServerId !== sid) continue;

      for (const triggerNode of flow.triggerNodes) {
        const triggerData = triggerNode.data as any;

        // Event trigger
        if (triggerData.triggerType === 'event') {
          const eventTrigger = triggerData as EventTriggerData;
          if (eventTrigger.eventName !== eventName) {
            continue;
          }

          if (eventFilterMismatch(eventTrigger, data)) continue;

          void this.executeFlow(flow, triggerNode.id, 'event', data);
        }

        // Command trigger (special case of text message)
        if (triggerData.triggerType === 'command' && eventName === 'notifytextmessage') {
          const match = matchCommand(triggerData as CommandTriggerData, data);
          if ('data' in match) void this.executeFlow(flow, triggerNode.id, 'command', match.data);
        }
      }
    }
  }


  private onSupportCaseTaken(configId: number, sid: number, data: Record<string, string>): void {
    for (const flow of this.flows.values()) {
      if (flow.serverConfigId !== configId || flow.virtualServerId !== sid) continue;
      for (const triggerNode of flow.triggerNodes) {
        const td = triggerNode.data as TriggerNodeData;
        if (td.triggerType === 'support' && !supportQueueMismatch(td, data)) void this.executeFlow(flow, triggerNode.id, 'support', data);
      }
    }
  }

  /** Watches exactly the virtual servers that a loaded flow has a recording trigger on. */
  private syncRecordingWatches(): void {
    const needed = new Set<string>();
    for (const flow of this.flows.values()) {
      if (flow.triggerNodes.some((t) => (t.data as TriggerNodeData).triggerType === 'recording')) needed.add(`${flow.serverConfigId}:${flow.virtualServerId}`);
    }
    this.recordingWatcher.sync(needed);
  }

  private onRecordingChange(configId: number, sid: number, change: RecordingChange): void {
    for (const flow of this.flows.values()) {
      if (flow.serverConfigId === configId && flow.virtualServerId === sid) this.fireRecording(flow, change);
    }
  }

  private fireRecording(flow: LoadedFlow, change: RecordingChange): void {
    for (const triggerNode of flow.triggerNodes) {
      const td = triggerNode.data as TriggerNodeData;
      if (td.triggerType === 'recording' && td.recordingEvent === change.kind && !recordingExclusion(td, change.data)) {
        void this.executeFlow(flow, triggerNode.id, 'recording', change.data);
      }
    }
  }

  private getNeededCommandChannelIds(configId: number, sid: number): number[] {
    const ids = new Set<number>();

    for (const flow of this.flows.values()) {
      if (flow.serverConfigId !== configId || flow.virtualServerId !== sid) continue;

      for (const t of flow.triggerNodes) {
        const td: any = t.data;
        if (td?.triggerType === 'command' && td.channelId) {
          const n = Number.parseInt(String(td.channelId), 10);
          if (Number.isFinite(n) && n > 0) ids.add(n);
        }
      }
    }
    return Array.from(ids);
  }

  private syncCommandListenersForPair(configId: number, sid: number): void {
    const needed = new Set(this.getNeededCommandChannelIds(configId, sid));
    const existing = new Set(this.eventBridge.getCommandListenerChannelIds(configId, sid));

    for (const cid of needed) {
      if (!existing.has(cid)) {
        this.eventBridge.connectCommandListener(configId, sid, cid).catch(err => {
          console.error(`[BotEngine] CMD listener connect failed for ${configId}:${sid}:${cid}: ${err.message}`);
        });
      }
    }

    for (const cid of existing) {
      if (!needed.has(cid)) {
        this.eventBridge.disconnectCommandListener(configId, sid, cid).catch(() => { });
      }
    }
  }


  /** Cancels one execution of this flow (#701); an AppError when it is not there or has already ended. */
  async cancelExecution(flowId: number, executionId: number, by: string): Promise<void> {
    if (!(await this.prisma.botExecution.findFirst({ where: { id: executionId, flowId }, select: { id: true } }))) throw new AppError(404, 'Execution not found');
    if (!(await this.flowRunner.cancel(executionId, `Cancelled by ${by}`, by))) throw new AppError(409, 'This execution has already ended', undefined, 'EXECUTION_ENDED');
  }

  /**
   * Starts a flow again with the trigger data of an execution that did not get to its end (#701): by hand only and from the
   * start, so what it did already happens again. Throws an AppError with the reason, and starts nothing, when it cannot.
   */
  async rerunExecution(flowId: number, executionId: number, by: string): Promise<void> {
    const row = await this.prisma.botExecution.findFirst({ where: { id: executionId, flowId } });
    if (!row) throw new AppError(404, 'Execution not found');
    if (!RERUNNABLE_STATUSES.includes(row.status)) throw new AppError(409, 'Only a failed, cancelled or interrupted execution can be run again', undefined, 'RERUN_STATUS');
    const loaded = async (): Promise<LoadedFlow> => {
      await this.reloading.get(flowId);
      const flow = this.flows.get(flowId);
      if (flow) return flow;
      const stored = await this.prisma.botFlow.findUnique({ where: { id: flowId }, select: { enabled: true, serverConfig: { select: { enabled: true } } } });
      if (stored?.enabled && !stored.serverConfig.enabled) throw new AppError(409, 'The server connection of this flow is switched off', undefined, 'RERUN_SERVER_OFF');
      throw new AppError(409, 'The flow is not running: switch it on first', undefined, 'RERUN_FLOW_OFF');
    };
    const eventData: Record<string, string> = JSON.parse(row.triggerData || '{}');
    await this.assertSamePeople(await loaded(), eventData);

    // Read again: it may have been switched off or saved while TeamSpeak was asked.
    const flow = await loaded();
    const ofType = flow.triggerNodes.filter((t) => (t.data as TriggerNodeData).triggerType === row.triggeredBy);
    // An execution from before the trigger node was stored: only when there is no doubt which one it was.
    if (!row.triggerNodeId && ofType.length > 1) {
      throw new AppError(409, 'This execution is older than the update that records its trigger, and the flow has several of this kind, so it is not known which one started it', undefined, 'RERUN_TRIGGER_UNKNOWN');
    }
    const trigger = row.triggerNodeId ? ofType.find((t) => t.id === row.triggerNodeId) : ofType[0];
    if (!trigger) throw new AppError(409, 'The trigger that started this execution is no longer in the flow', undefined, 'RERUN_TRIGGER_GONE');
    const stored = this.executeFlow(flow, trigger.id, row.triggeredBy, eventData, { of: row.id, by });
    if (!stored) throw new AppError(409, `This flow already has ${this.maxConcurrentPerFlow} executions running, its limit`, undefined, 'RERUN_BUSY');
    await stored;
  }

  /**
   * TeamSpeak starts counting client ids afresh when the server restarts, so an old id can be somebody else by now, whom the
   * flow would then kick or ban; the same goes for a database id once the connection leads to another server. Refuses both.
   * A person who is gone is no obstacle, and data that names only the client id cannot be checked.
   */
  private async assertSamePeople(flow: LoadedFlow, data: Record<string, string>): Promise<void> {
    // Without WebQuery access the flow cannot send TeamSpeak a command either.
    const client = this.connectionPool.tryGetClient(flow.serverConfigId);
    if (!client) return;
    const ask = async (command: string, params: Record<string, string>): Promise<any> => {
      try {
        return (await client.execute(flow.virtualServerId, command, params))?.[0];
      } catch (err) {
        if (err instanceof TSApiError && err.code === TS_NO_SUCH_CLIENT) return undefined;
        throw err;
      }
    };
    const people = [
      { clid: data.clid, uid: data.client_unique_identifier, cldbid: data.client_database_id },
      { clid: data.invokerid, uid: data.invokeruid, cldbid: undefined },
    ];
    for (const { clid, uid, cldbid } of people) {
      if (!uid && !cldbid) continue;
      const online = Number(clid) ? await ask('clientinfo', { clid }) : undefined;
      const now = online ?? (uid && cldbid ? await ask('clientdbinfo', { cldbid }) : undefined);
      if (!now || (uid ? now.client_unique_identifier === uid : String(now.client_database_id) === cldbid)) continue;
      const who = String(now.client_nickname ?? '?');
      throw new AppError(409, `${online ? `Client ID ${clid}` : `Database ID ${cldbid}`} from the trigger data belongs to "${who}" by now, not to the person who triggered the flow. Nothing was started`, who, 'RERUN_OTHER_CLIENT');
    }
  }

  /**
   * Starts one execution; null when the flow already runs its limit and the trigger was dropped. The promise is for a
   * caller who has to know that the execution is on record: it settles when its row is written, or could not be.
   */
  private executeFlow(flow: LoadedFlow, triggerNodeId: string, triggerType: string, eventData: Record<string, string>, rerun?: Rerun): Promise<void> | null {
    const current = this.executionCounts.get(flow.id) || 0;
    if (current >= this.maxConcurrentPerFlow) {
      // Somebody who starts one by hand is told so instead.
      if (!rerun) this.recordDrop(flow, triggerType, current);
      return null;
    }
    console.log(`[BotEngine] Executing flow ${flow.id} ('${flow.name}') triggered by ${triggerType}`);

    // Extract timezone from the trigger node (if cron trigger has one)
    const triggerNode = flow.flowData.nodes.find(n => n.id === triggerNodeId);
    const triggerData = triggerNode?.data as any;
    const timezone = triggerData?.timezone as string | undefined;

    const stored = new Promise<void>((resolve, reject) => {
      this.track(flow.id, () => this.flowRunner.execute(flow, triggerNodeId, triggerType, eventData, timezone, rerun, resolve).catch((err) => { reject(err); throw err; }));
    });
    stored.catch(() => { /* logged by track(); most callers do not wait for it */ });
    return stored;
  }

  /** Counts an execution against its flow's limit while it runs. */
  private track(flowId: number, run: () => Promise<void>): void {
    this.executionCounts.set(flowId, (this.executionCounts.get(flowId) || 0) + 1);
    run()
      .catch(err => {
        console.error(`[BotEngine] Flow ${flowId} execution error: ${err.message}`);
      })
      .finally(() => {
        const count = (this.executionCounts.get(flowId) || 1) - 1;
        if (count > 0) this.executionCounts.set(flowId, count);
        else this.executionCounts.delete(flowId);
      });
  }

  /**
   * Goes on with the executions the previous process left waiting in a Delay. They count against
   * their flow's limit again, as they did before the restart, but are never dropped by it. Run
   * once at startup, after start() and once the music bots are wired in.
   */
  async resumeWaitingExecutions(): Promise<void> {
    const rows = await this.prisma.botExecution.findMany({
      where: { status: 'waiting' },
      select: { id: true, flowId: true, triggeredBy: true, triggerData: true, resumeNodeId: true, resumeAt: true, state: true, startedAt: true, triggerNodeId: true },
    });
    for (const row of rows) {
      const flow = this.flows.get(row.flowId);
      if (!flow) {
        await this.prisma.botExecution.update({ where: { id: row.id }, data: { status: 'cancelled', endedAt: new Date(), error: FLOW_OFF_WHILE_WAITING, state: null } });
        continue;
      }
      this.track(flow.id, () => this.flowRunner.resume(flow, row));
    }
    if (rows.length) console.log(`[BotEngine] ${rows.length} execution(s) found waiting in a Delay after the restart`);

    // An approval decided just before the previous process stopped, whose execution never went on:
    // interrupted, never repeated (at most once, as with R5).
    const stranded = await this.prisma.botExecution.updateMany({
      where: { status: 'awaiting_approval', approval: { status: { not: 'pending' } } },
      data: { status: 'interrupted', endedAt: new Date(), error: 'Interrupted: the backend stopped right after the approval was decided', state: null },
    });
    if (stranded.count) console.log(`[BotEngine] ${stranded.count} execution(s) interrupted: decided approval, not continued before the restart`);
    // Approvals that expired while the backend was down take their 'expired' output now (#49 decision 6).
    await this.expireApprovals();
    this.approvalTimer ??= setInterval(() => { this.expireApprovals().catch((err) => console.error(`[BotEngine] Approval expiry failed: ${err.message}`)); }, APPROVAL_TICK_MS);
    this.approvalTimer.unref();
  }

  /** Every pending approval whose time is up goes on at 'expired'. */
  async expireApprovals(): Promise<void> {
    const due = await this.prisma.flowApproval.findMany({ where: { status: 'pending', expiresAt: { lte: new Date() } }, select: { id: true } });
    for (const { id } of due) await this.decideApproval(id, 'expired', 'System');
  }

  /**
   * Decides an approval (#49) and goes on with its execution at that output. Only the first
   * decision counts: 'gone' when it was decided or expired already, 'cancelled' when its execution
   * was cancelled meanwhile, by hand or with its flow being switched off.
   */
  async decideApproval(id: number, outcome: ApprovalOutcome, decidedBy: string): Promise<'ok' | 'gone' | 'cancelled'> {
    const approval = await this.prisma.flowApproval.findUnique({ where: { id }, include: { execution: true } });
    if (approval?.status === 'cancelled') return 'cancelled';
    if (!approval || approval.status !== 'pending') return 'gone';
    await this.reloading.get(approval.flowId);
    const now = new Date();
    // A person's decision after the time is up comes too late; the expiry takes over.
    if (outcome !== 'expired' && approval.expiresAt <= now) return 'gone';
    // No flow is loaded any more, which would look like a flow that was switched off. Left pending, it is there after the restart.
    if (this.stopped) throw new AppError(503, 'The backend is restarting. The approval stays open, decide it again in a moment', undefined, 'APPROVAL_RESTARTING');
    const flow = this.flows.get(approval.flowId);
    const status = flow ? outcome : 'cancelled';
    const claimed = await this.prisma.flowApproval.updateMany({ where: { id, status: 'pending' }, data: { status, decidedAt: now, decidedBy } });
    if (claimed.count === 0) return 'gone';
    if (!flow) {
      await this.prisma.botExecution.updateMany({
        where: { id: approval.executionId, status: 'awaiting_approval' },
        data: { status: 'cancelled', endedAt: now, error: FLOW_OFF_WHILE_WAITING, state: null },
      });
      return 'cancelled';
    }
    const waitedMs = now.getTime() - approval.createdAt.getTime();
    // Counts against the flow's limit while it runs again, but is never dropped by it.
    this.track(flow.id, () => this.flowRunner.continueAfterApproval(flow, approval.execution, outcome, decidedBy, waitedMs));
    return 'ok';
  }

  /**
   * Leaves a trace of a dropped trigger in the flow's execution history. Under
   * overload a row per dropped trigger would add to the very load that caused
   * it, so all drops of one flow and trigger type within a minute share one
   * 'dropped' row: written at the first drop, its count updated when the
   * minute is over.
   */
  private recordDrop(flow: LoadedFlow, triggerType: string, running: number): void {
    console.warn(`[BotEngine] Flow ${flow.id} ('${flow.name}') dropped a ${triggerType} trigger: ${running} of ${this.maxConcurrentPerFlow} concurrent executions already running`);

    const key = `${flow.id}:${triggerType}`;
    const open = this.dropWindows.get(key);
    if (open) {
      open.count++;
      return;
    }
    const executionId = this.prisma.botExecution.create({
      data: {
        flowId: flow.id,
        triggeredBy: triggerType,
        triggerData: JSON.stringify({ dropped: 1 }),
        status: 'dropped',
        endedAt: new Date(),
        error: `Concurrency limit reached (${this.maxConcurrentPerFlow} executions running)`,
      },
    }).then(row => row.id, err => {
      console.error(`[BotEngine] Could not record dropped trigger of flow ${flow.id}: ${err.message}`);
      return null;
    });
    const timer = setTimeout(() => { void this.closeDropWindow(key); }, DROP_WINDOW_MS);
    timer.unref();
    this.dropWindows.set(key, { count: 1, executionId, timer });
  }

  private async closeDropWindow(key: string): Promise<void> {
    const window = this.dropWindows.get(key);
    if (!window) return;
    this.dropWindows.delete(key);
    clearTimeout(window.timer);
    const id = await window.executionId;
    if (id === null || window.count === 1) return;
    await this.prisma.botExecution.update({
      where: { id },
      data: { triggerData: JSON.stringify({ dropped: window.count }), endedAt: new Date() },
    }).catch(err => console.error(`[BotEngine] Could not update dropped count of execution ${id}: ${err.message}`));
  }

  private setupCronJobs(): void {
    for (const flow of this.flows.values()) {
      this.setupCronJobsForFlow(flow.id);
    }
  }

  private setupCronJobsForFlow(flowId: number): void {
    const flow = this.flows.get(flowId);
    if (!flow) return;

    for (const triggerNode of flow.triggerNodes) {
      const triggerData = triggerNode.data as any;
      if (triggerData.triggerType !== 'cron') continue;

      const cronData = triggerData as CronTriggerData;
      if (!cron.validate(cronData.cronExpression)) {
        console.error(`[BotEngine] Invalid cron expression '${cronData.cronExpression}' in flow ${flowId}`);
        continue;
      }

      const task = cron.schedule(cronData.cronExpression, () => {
        void this.executeFlow(flow, triggerNode.id, 'cron', {});
      }, {
        timezone: cronData.timezone || 'UTC',
      });

      this.cronJobs.push({ flowId, nodeId: triggerNode.id, task });
    }
  }

  private buildWebhookRegistry(): void {
    for (const flow of this.flows.values()) {
      this.buildWebhookRegistryForFlow(flow.id);
    }
  }

  private buildWebhookRegistryForFlow(flowId: number): void {
    const flow = this.flows.get(flowId);
    if (!flow) return;

    for (const triggerNode of flow.triggerNodes) {
      const triggerData = triggerNode.data as any;
      if (triggerData.triggerType !== 'webhook') continue;

      const whData = triggerData as WebhookTriggerData;
      this.webhookEntries.push({
        flowId,
        nodeId: triggerNode.id,
        path: whData.webhookPath,
        method: whData.method || 'POST',
        secret: whData.secret || undefined,
        requireSignature: whData.requireSignature === true,
      });
    }
  }

  private teardownCronJobs(flowId?: number): void {
    const toRemove = flowId !== undefined
      ? this.cronJobs.filter(j => j.flowId === flowId)
      : this.cronJobs;

    for (const entry of toRemove) {
      void entry.task.stop();
    }

    this.cronJobs = flowId !== undefined
      ? this.cronJobs.filter(j => j.flowId !== flowId)
      : [];
  }

  private startAnimationsForFlow(flowId: number, serverConfigId: number, virtualServerId: number): void {
    const flow = this.flows.get(flowId);
    if (!flow) return;

    const animNodes = flow.flowData.nodes.filter(
      n => n.type === 'action' && (n.data as any).actionType === 'animatedChannel'
    );

    if (animNodes.length === 0) return;

    this.animationManager.stopAnimation(flowId);
    for (const node of animNodes) {
      const config = animationConfig(node.data as AnimatedChannelActionData);
      // Looked up per frame, not captured here: the connection can be edited while the animation runs.
      // The bot identity, like every other flow action, so the renames show up under its name in TeamSpeak's logs.
      this.animationManager.startAnimation(flowId, node.id, virtualServerId, config, () => this.connectionPool.getBotClient(serverConfigId));
    }
  }

  /** The engine starting and stopping concerns the whole instance (all flows, all servers): admins only. */
  private broadcast(type: string, payload: any): void {
    sendToAudience(this.wss, type, payload, instanceAudience);
  }
}
