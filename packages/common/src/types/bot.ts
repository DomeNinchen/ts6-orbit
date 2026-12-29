import type { VariableType } from '../utils/variable-types.js';
import type { FlowTestResponse } from './flow-test.js';
import type { UserAvatarRef } from './auth.js';
// Bot Flow Types

export interface FlowDefinition {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

export interface FlowNode {
  id: string;
  type: NodeType;
  position: { x: number; y: number };
  data: NodeData;
}

export interface FlowEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string; // 'true' | 'false' for condition nodes, 'case_N' | 'else' for switch nodes
  label?: string;
}

export type NodeType = 'trigger' | 'action' | 'condition' | 'delay' | 'variable' | 'log' | 'loop' | 'rateLimit' | 'switch' | 'debounce' | 'approval' | 'subflowStart' | 'subflowExit' | 'subflowCall';

export type NodeData = TriggerNodeData | ActionNodeData | ConditionNodeData | DelayNodeData | VariableNodeData | LogNodeData | LoopNodeData | RateLimitNodeData | SwitchNodeData | DebounceNodeData | ApprovalNodeData | SubflowStartNodeData | SubflowExitNodeData | SubflowCallNodeData;

// --- Trigger Types ---
export type TriggerNodeData =
  | EventTriggerData
  | CronTriggerData
  | WebhookTriggerData
  | CommandTriggerData
  | SupportTriggerData
  | RecordingTriggerData;

export interface EventTriggerData {
  triggerType: 'event';
  label: string;
  eventName: string;
  filters?: Record<string, string>;
}

export interface CronTriggerData {
  triggerType: 'cron';
  label: string;
  cronExpression: string;
  timezone?: string;
}

export interface WebhookTriggerData {
  triggerType: 'webhook';
  label: string;
  webhookPath: string;
  method: 'GET' | 'POST';
  secret?: string;
  /** Only calls signed with the secret (X-Webhook-Timestamp + X-Webhook-Signature) fire; the bare secret is not enough. */
  requireSignature?: boolean;
}

/**
 * A support queue event (R14 stage 4): no SSH needed, the queue job and the web take fire it.
 * queueId empty = every queue of the flow's virtual server. The event data is SUPPORT_TRIGGER_FIELDS.
 */
export interface SupportTriggerData {
  triggerType: 'support';
  label: string;
  supportEvent: 'taken';
  queueId?: string;
}

/**
 * A client starts or stops TeamSpeak's built-in recording. TeamSpeak sends no query event for
 * it, so the backend reads `clientlist -voice` on a timer (no SSH needed). Every voice client in
 * every channel counts; the exclusions are comma lists of ids. Event data: RECORDING_TRIGGER_FIELDS.
 */
export interface RecordingTriggerData {
  triggerType: 'recording';
  label: string;
  recordingEvent: 'started' | 'stopped';
  excludeServerGroups?: string;
  excludeChannels?: string;
}

export interface CommandTriggerData {
  triggerType: 'command';
  label: string;
  commandPrefix: string;
  commandName: string;
  description?: string;
  channelId?: string;
}

// --- Action Types ---
export type ActionNodeData =
  | KickActionData
  | BanActionData
  | MoveActionData
  | MessageActionData
  | PokeActionData
  | ChannelCreateActionData
  | ChannelEditActionData
  | ChannelDeleteActionData
  | GroupAddClientActionData
  | GroupRemoveClientActionData
  | WebQueryActionData
  | WebhookActionData
  | HttpRequestActionData
  | AfkMoverActionData
  | IdleKickerActionData
  | PokeGroupActionData
  | RankCheckActionData
  | TempChannelCleanupActionData
  | AnimatedChannelActionData
  | GenerateCodeActionData
  | CountOnlineInGroupsActionData
  | ListMembershipActionData
  | SupportEnqueueActionData
  | ExclusiveGroupsActionData
  | ServerNameActionData
  | InactiveChannelsActionData
  | InactiveClientsActionData
  | RankBonusActionData
  | ChannelPoolActionData;

/** Most attempts the "Retry" setting of an action allows (1 = no retry). */
export const RETRY_MAX_ATTEMPTS = 5;

/**
 * Editor node types whose action can be retried: one step against one target. Bulk, smart and
 * voice actions are left out - a retry would redo the part they had already done.
 */
export const RETRY_EDITOR_TYPES: readonly string[] = [
  'action_message', 'action_poke', 'action_kick', 'action_ban', 'action_move',
  'action_channelCreate', 'action_channelEdit', 'action_channelDelete', 'action_groupAdd', 'action_groupRemove',
  'action_webquery', 'action_webhook', 'action_httpRequest',
];

/**
 * On an action node of a RETRY_EDITOR_TYPES type: attempts in all, 2-RETRY_MAX_ATTEMPTS (absent = 1,
 * no retry). Only transient failures are tried again; the last one takes the error output.
 */
export interface RetrySetting {
  retryAttempts?: number;
}

/**
 * Gives (or, negative, takes away) rank-system time to one client (roadmap #38/#39 stage 3). Only while
 * the rank system runs on the virtual server; positive amounts count against its daily bonus cap. The
 * change is kept with the flow's name and the reason, and the client's tier group follows at once.
 */
export interface RankBonusActionData {
  actionType: 'rankBonus';
  label: string;
  /** The client's database ID, usually {{event.client_database_id}}. */
  clientDbId: string;
  /** Hours, may be negative; placeholders allowed. */
  hours: string;
  reason: string;
}

export interface KickActionData {
  actionType: 'kick';
  label: string;
  reasonId: 4 | 5;
  reasonMsg: string;
}

export interface BanActionData {
  actionType: 'ban';
  label: string;
  duration?: number;
  reason?: string;
}

export interface MoveActionData {
  actionType: 'move';
  label: string;
  channelId: string;
}

export interface MessageActionData {
  actionType: 'message';
  label: string;
  targetMode: 1 | 2 | 3;
  target?: string;
  message: string;
}

export interface PokeActionData {
  actionType: 'poke';
  label: string;
  message: string;
}

export interface ChannelCreateActionData {
  actionType: 'channelCreate';
  label: string;
  params: Record<string, string>;
}

export interface GroupAddClientActionData {
  actionType: 'groupAddClient';
  label: string;
  groupId: string;
}

export interface GroupRemoveClientActionData {
  actionType: 'groupRemoveClient';
  label: string;
  groupId: string;
}

export interface WebQueryActionData {
  actionType: 'webquery';
  label: string;
  command: string;
  params: Record<string, string>;
  storeAs?: string;
}

export interface WebhookActionData {
  actionType: 'webhook';
  label: string;
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  storeAs?: string;
  /** Test mode only (#51): the answer that stands in for the real one. */
  testResponse?: FlowTestResponse;
}

export interface ChannelEditActionData {
  actionType: 'channelEdit';
  label: string;
  channelId: string;
  params: Record<string, string>;
}

export interface ChannelDeleteActionData {
  actionType: 'channelDelete';
  label: string;
  channelId: string;
  force?: boolean;
}

export interface HttpRequestActionData {
  actionType: 'httpRequest';
  label: string;
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  storeAs?: string;
  /** Test mode only (#51): the answer that stands in for the real one. */
  testResponse?: FlowTestResponse;
}

export interface AfkMoverActionData {
  actionType: 'afkMover';
  label: string;
  afkChannelId: string;
  idleThresholdSeconds: number;
  exemptGroupIds?: string;
  exemptChannelIds?: string;
  /**
   * Only clients muted this way: 'input' (microphone), 'output' (speakers), 'any' (either one).
   * Unset or '' = everyone idle long enough. Muting resets TeamSpeak's idle time (measured), so
   * "muted and idle for N seconds" means muted for at least N seconds without doing anything else.
   */
  mutedOnly?: '' | 'input' | 'output' | 'any';
}

export interface IdleKickerActionData {
  actionType: 'idleKicker';
  label: string;
  idleThresholdSeconds: number;
  reason?: string;
  exemptGroupIds?: string;
}

export interface PokeGroupActionData {
  actionType: 'pokeGroup';
  label: string;
  groupId: string;
  message: string;
}

export interface RankCheckActionData {
  actionType: 'rankCheck';
  label: string;
  ranks: string;
  /**
   * How the hours in `ranks` are measured:
   * - 'accumulatedTime' (default): total time actually spent connected,
   *   summed across every session and persisted between them.
   * - 'firstConnectionAge': time since the client's TS database record was
   *   first created (`client_created`), regardless of how much of that time
   *   was actually spent online.
   */
  mode?: 'accumulatedTime' | 'firstConnectionAge';
  /** Comma-separated server group IDs to skip entirely (e.g. a "Bot" group). ServerQuery clients are always skipped regardless of this. */
  excludeGroupIds?: string;
}

export interface TempChannelCleanupActionData {
  actionType: 'tempChannelCleanup';
  label: string;
  parentChannelId: string;
  protectedChannelIds?: string;
}

export interface AnimatedChannelActionData {
  actionType: 'animatedChannel';
  label: string;
  channelId: string;
  text: string;
  style: 'scroll' | 'typewriter' | 'bounce' | 'blink' | 'wave' | 'alternateCase';
  intervalSeconds: string;
  prefix: string;
  /** For {{time.*}} in the text; unset is the backend's own clock. */
  timezone?: string;
}

export interface CountOnlineInGroupsActionData {
  actionType: 'countOnlineInGroups';
  label: string;
  /** Comma-separated server group IDs - counts online clients belonging to any of them. */
  groupIds: string;
  /** Comma-separated channel IDs whose clients are not counted (e.g. an AFK channel). Optional. */
  excludeChannelIds?: string;
  /** Comma-separated server group IDs whose members are not counted, even when they are in `groupIds`. */
  excludeGroupIds?: string;
  /** Leave out this manager's own music bots, recognised by their unique ID. */
  excludeOwnMusicBots?: boolean;
  /** Temp variable name to store the resulting count under (as a number, referenced via {{temp.<storeAs>}}). */
  storeAs: string;
  /** Optional temp variable for the counted clients' nicknames, sorted, one per line ('' when nobody). */
  storeNamesAs?: string;
  /** Clients marked away are not counted (and not named). */
  skipAway?: boolean;
}

/**
 * Server groups that exclude each other, listed by priority (first = kept): a client in more
 * than one keeps the first listed and loses the others. Covers offline members too
 * (servergroupclientlist), unless `onlyTriggeringClient` limits it to the event's client.
 */
export interface ExclusiveGroupsActionData {
  actionType: 'exclusiveGroups';
  label: string;
  /** Comma-separated server group IDs, highest priority first. */
  groupIds: string;
  /** Only the client of the triggering event (event.client_database_id + client_servergroups), no reads. */
  onlyTriggeringClient?: boolean;
}

/** Sets virtualserver_name, nothing else; cut to TeamSpeak's 64 characters, skipped when unchanged. */
export interface ServerNameActionData {
  actionType: 'serverName';
  label: string;
  /** Name template, placeholders allowed. */
  name: string;
}

/**
 * Deletes channels below the given parents that have been empty for `inactiveDays` (at most 50 per
 * run). The last use per channel is kept in the flow's storage, because TeamSpeak's seconds_empty
 * restarts at server start. Dry run (the default) only logs which channels it would delete.
 */
export interface InactiveChannelsActionData {
  actionType: 'inactiveChannels';
  label: string;
  /** Comma-separated parent channel IDs; only their direct sub-channels are looked at. */
  parentChannelIds: string;
  inactiveDays: number;
  /** Permanent channels too; otherwise only semi-permanent ones. */
  includePermanent?: boolean;
  protectedChannelIds?: string;
  /** false only when explicitly switched off. */
  dryRun: boolean;
}

/**
 * Deletes client database entries not connected for `inactiveDays` (at most 50 per run), never
 * members of `exemptGroupIds`. Dry run (the default) only logs whom it would delete.
 */
export interface InactiveClientsActionData {
  actionType: 'inactiveClients';
  label: string;
  inactiveDays: number;
  exemptGroupIds?: string;
  /** false only when explicitly switched off. */
  dryRun: boolean;
}

/**
 * Keeps `minFree` empty channels named after `nameTemplate` below a parent: creates the lowest free
 * numbers up to `maxChannels`, and (unless `removeExtra` is false) deletes empty ones beyond
 * `minFree`, highest numbers first. Only direct sub-channels whose name matches the template count.
 */
export interface ChannelPoolActionData {
  actionType: 'channelPool';
  label: string;
  parentChannelId: string;
  /** Must contain {n}, e.g. "Talk {n}". */
  nameTemplate: string;
  minFree: number;
  maxChannels: number;
  /** 'semi' (default) or 'permanent'. */
  channelKind?: 'semi' | 'permanent';
  /** 0 or unset = unlimited. */
  maxClients?: number;
  removeExtra: boolean;
}

/** Moves the triggering client (event.clid) into a support queue's waiting channel; the queue job then queues them. */
export interface SupportEnqueueActionData {
  actionType: 'supportEnqueue';
  label: string;
  queueId: string;
}

export interface ListMembershipActionData {
  actionType: 'listMembership';
  label: string;
  operation: 'add' | 'remove';
  /** Name of a persistent flow variable holding a JSON array - created automatically on first use. */
  listName: string;
  /** 'global': the list is a variable every flow of this virtual server shares. Default 'flow'. */
  scope?: VariableScope;
  /** Value to add/remove - goes through template resolution (e.g. {{event.client_unique_identifier}}). */
  value: string;
}

// --- Condition ---
export interface ConditionNodeData {
  nodeType: 'condition';
  label: string;
  expression: string;
}

// --- Rate Limit ---
/**
 * Lets at most `limit` runs per `windowSeconds` through, counted per `key` (a template, e.g.
 * {{event.invokeruid}}; empty = one counter for the node). Output 'true' = within the limit,
 * 'false' = over it. Counted in memory, so a backend restart starts the counts afresh.
 */
export interface RateLimitNodeData {
  nodeType: 'rateLimit';
  label: string;
  key: string;
  limit: number;
  windowSeconds: number;
}

// --- Switch ---
/** Most cases a Switch node can have (plus its 'else' output). */
export const SWITCH_MAX_CASES = 10;

/**
 * Checks `cases` in order (expressions in the Condition node's format) and continues on the
 * output of the first true one, 'case_1' .. 'case_N'; with none true, on 'else'.
 */
export interface SwitchNodeData {
  nodeType: 'switch';
  label: string;
  cases: string[];
}

// --- Debounce ---
/** Longest quiet time a Debounce node waits for. */
export const DEBOUNCE_MAX_SECONDS = 300;
/**
 * Lets a burst of runs through once: a run waits `waitSeconds`; another run with the same `key`
 * (a template; empty = one for the node) arriving meanwhile ends the waiting one (completed,
 * merged) and waits afresh. The last one goes on with its own event data and temp.debounceCount.
 * Kept in memory: a backend restart interrupts the waiting run.
 */
export interface DebounceNodeData {
  nodeType: 'debounce';
  label: string;
  key: string;
  waitSeconds: number;
}

// --- Approval (#49) ---
/** How long an Approval node waits for a decision when none is set, and the bounds, in minutes. */
export const APPROVAL_DEFAULT_MINUTES = 60;
export const APPROVAL_MIN_MINUTES = 1;
export const APPROVAL_MAX_MINUTES = 1440;
/** The outputs of an Approval node. */
export const APPROVAL_OUTPUTS = ['approved', 'rejected', 'expired'] as const;
export type ApprovalOutcome = (typeof APPROVAL_OUTPUTS)[number];

/**
 * Stops the execution until a person with bots.approve decides in the web UI, or `timeoutMinutes`
 * pass; it then goes on at 'approved', 'rejected' or 'expired'. The execution waits in the
 * database (status 'awaiting_approval'), so a backend restart does not lose it. Only allowed where
 * nothing else of the execution waits behind it (no loop, no sibling branch, no subflow).
 */
export interface ApprovalNodeData {
  nodeType: 'approval';
  label: string;
  /** Shown to whoever decides; a template. */
  text: string;
  timeoutMinutes: number;
  /** Comma list of role keys that may decide (empty = everyone with bots.approve); the admin always may. */
  approverRoles: string;
  /** Comma list of server group ids whose online members are told; empty = nobody. */
  notifyGroupIds: string;
  notifyMode: 'message' | 'poke';
}

export type FlowApprovalStatus = 'pending' | ApprovalOutcome | 'cancelled';

/** What the person deciding sees: the node's text, the trigger's data and the actions on the 'approved' output, values filled in. */
export interface FlowApprovalContext {
  text: string;
  eventData: Record<string, string>;
  actions: { label: string; actionType: string; fields: Record<string, string> }[];
}

export interface FlowApprovalItem {
  id: number;
  flowId: number;
  flowName: string;
  serverConfigId: number;
  virtualServerId: number;
  executionId: number;
  triggeredBy: string;
  status: FlowApprovalStatus;
  context: FlowApprovalContext;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  userAvatar?: UserAvatarRef;
  /** Whether the caller may decide this one (pending, and the node allows the caller's role). */
  mayDecide: boolean;
}

// --- Subflows (#41) ---
/** A flow's kind: a normal flow with triggers, or a subflow other flows call (no trigger, never switched on). */
export type BotFlowKind = 'flow' | 'subflow';
/** Most subflows nested inside one another in one execution (the calling flow is depth 0). */
export const SUBFLOW_MAX_DEPTH = 5;
/** A Call Subflow node's time limit when none is set, and the most it may be set to. */
export const SUBFLOW_DEFAULT_TIMEOUT_SECONDS = 30;
export const SUBFLOW_MAX_TIMEOUT_SECONDS = 600;

export interface SubflowParam {
  name: string;
  type: VariableType;
}

/** A subflow's entry: the parameters a caller hands it, which it reads as event.<name>. */
export interface SubflowStartNodeData {
  nodeType: 'subflowStart';
  label: string;
  params: SubflowParam[];
}

/** Ends the subflow on this output: the caller goes on along the connection leaving its port named by this node's id. */
export interface SubflowExitNodeData {
  nodeType: 'subflowExit';
  label: string;
  /** Shown on the caller's port. */
  name: string;
  /** Return values (templates, resolved in the subflow), in the caller's temp.<storeAs>.<name>. */
  values: { name: string; value: string }[];
}

/**
 * Runs subflow `subflowId` (same virtual server) inside this execution and waits for it. Goes on along
 * the port of the exit it reached ('<exit node id>'), or 'error' (failure, time limit, depth, missing).
 */
export interface SubflowCallNodeData {
  nodeType: 'subflowCall';
  label: string;
  subflowId: number;
  /** Parameter name -> template, resolved in the caller. */
  params: Record<string, string>;
  storeAs: string;
  timeoutSeconds: number;
}

// --- Delay ---
export interface DelayNodeData {
  nodeType: 'delay';
  label: string;
  delayMs: number;
}

// --- Variable ---
export type VariableScope = 'flow' | 'global';

export interface VariableNodeData {
  nodeType: 'variable';
  label: string;
  operation: 'set' | 'increment' | 'append' | 'get';
  variableName: string;
  /** 'global': a variable every flow of this virtual server shares ({{global.name}}). Default 'flow'. */
  scope?: VariableScope;
  /**
   * What a write must look like (default text). A flow variable takes this type; a global one keeps
   * the type it has and takes this only when the write creates it.
   */
  varType?: VariableType;
  /** Not used when operation is 'get'. */
  value?: string;
  /** Only used when operation is 'get' - which temp.* slot to store the read value in. */
  storeAs?: string;
}

// --- Loop ---
export interface LoopNodeData {
  nodeType: 'loop';
  label: string;
  /** Name of an existing temp variable holding an array (e.g. a WebQuery node's "Store As" result) - not wrapped in {{temp. }}. */
  arrayVariable: string;
  /** Name to expose the current item under on each iteration (as `{{temp.<itemVariable>}}`), and its position as `{{temp.<itemVariable>_index}}`. Restored to whatever it was before the loop once all iterations finish. */
  itemVariable: string;
  /** Optional cap on how many items to process, below the server-enforced hard ceiling. */
  maxIterations?: number;
}

// --- Generate Code ---
export interface GenerateCodeActionData {
  actionType: 'generateCode';
  label: string;
  length?: number;
  storeAs?: string;
  numericOnly?: boolean;  
}

// --- Log ---
export interface LogNodeData {
  nodeType: 'log';
  label: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
}

// Bot Flow (from API)
export interface BotFlowSummary {
  id: number;
  name: string;
  description: string | null;
  serverConfigId: number;
  virtualServerId: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  executionCount?: number;
  lastExecution?: string;
}

export interface BotFlowDetail extends BotFlowSummary {
  flowData: FlowDefinition;
}

export interface BotExecutionSummary {
  id: number;
  flowId: number;
  triggeredBy: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startedAt: string;
  endedAt: string | null;
  error: string | null;
}

export interface BotLogEntry {
  id: number;
  executionId: number | null;
  nodeId: string | null;
  nodeName: string | null;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  data: Record<string, any> | null;
  timestamp: string;
}

/** GET /api/servers/:configId/vs/:sid/global-variables: the virtual server's global flow variables. */
export interface GlobalVariableList {
  variables: Array<{
    id: number;
    name: string;
    value: string;
    type: VariableType;
    description: string | null;
    updatedAt: string;
    /** Flows of this virtual server that name it ({{global.name}}, or a Variable/List node set to global). */
    usedBy: Array<{ id: number; name: string }>;
  }>;
  /** Flows with a global variable whose name is built at run time: the "used by" lists cannot see those. */
  dynamicNameFlows: Array<{ id: number; name: string }>;
}

/** One period of a flow's metrics; a run counts in the period it started in. */
export interface FlowMetricsRow {
  days: number;
  /** Every run that started, the ones still going included; dropped triggers never became one. */
  runs: number;
  completed: number;
  failed: number;
  /** Cancelled or interrupted. */
  stopped: number;
  /** Triggers dropped at the limit of concurrent runs. */
  dropped: number;
  /** Mean time from start to end of the completed and failed runs, waits included; null without any. */
  avgMs: number | null;
  /** The stored history does not reach back over the whole period. */
  partial: boolean;
}

export interface FlowMetrics {
  rows: FlowMetricsRow[];
  /** Where the history begins, when a row is partial. */
  since: string | null;
}
