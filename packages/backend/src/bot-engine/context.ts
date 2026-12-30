import { Parser } from 'expr-eval-fork';
import type { PrismaClient } from '../generated/prisma/client.js';
import { commaListHasExact } from '../utils/group-match.js';
import type { FlowTestTrace } from './flow-test-trace.js';
import { asVariableType, normalizeVariableValue, typedVariableValue, type FlowNode, type VariableScope, type VariableType } from '@ts6/common';

// shortcut: one backend process runs every flow, so an in-process queue per variable is enough;
// a second process writing the same database would need a database-side lock.
const variableLocks = new Map<string, Promise<unknown>>();

/** Runs `fn` after every earlier call for the same key has finished (read-change-write without a lost update). */
export function withVariableLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (variableLocks.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  variableLocks.set(key, tail);
  void tail.then(() => { if (variableLocks.get(key) === tail) variableLocks.delete(key); });
  return run;
}

export const globalVariableLockKey = (configId: number, sid: number, name: string) => `global:${configId}:${sid}:${name}`;

/** A write that does not fit the variable's type (#50): the node's error output takes it, or the run fails with this message. */
export class VariableTypeError extends Error {}

/** The flow's switch "missing variables are errors" is on and a node read one that does not exist: ends the run, no error output takes it (#701). */
export class MissingVariableError extends Error {}

/** Set only when something failed or was tried again, so a flow may read them any time. */
const OPTIONAL_TEMPS = new Set(['lastError', 'attempts']);

/** What everything one execution runs shares, the subflows it calls included: how to cancel it, and where it is. */
export interface RunHandle {
  flowId: number;
  /** Unset until its row is written. */
  executionId?: number;
  abort: AbortController;
  /** Its name when the run began: still known while the flow is loaded again and while the backend shuts down. */
  flowName: string;
  /** The node it works on, or waits in, right now. */
  node?: FlowNode;
}

function checkedValue(name: string, value: string, type: VariableType): string {
  const r = normalizeVariableValue(value, type);
  if (!r.ok) throw new VariableTypeError(`Variable '${name}' (${type}): ${r.error}`);
  return r.value;
}

/** The items of a list variable; an empty one is an empty list. */
export function storedList(name: string, current: string): string[] {
  if (!current) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(current); } catch { parsed = undefined; }
  if (!Array.isArray(parsed)) throw new VariableTypeError(`Variable '${name}' (list): the stored value is not a JSON list`);
  return parsed.map(String);
}

function resolveDotPath(obj: any, path: string): any {
  const parts = path.split('.');
  let current = obj;
  for (const part of parts) {
    if (current == null || typeof current !== 'object') return undefined;
    current = current instanceof Map ? current.get(part) : current[part];
  }
  return current;
}

function getTimeValues(timezone?: string): Record<string, string | number> {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');

  if (timezone && timezone !== 'UTC') {
    try {
      const fmt = (opts: Intl.DateTimeFormatOptions) =>
        new Intl.DateTimeFormat('en-US', { ...opts, timeZone: timezone }).format(now);
      const hours = Number(fmt({ hour: 'numeric', hour12: false }));
      const minutes = Number(fmt({ minute: 'numeric' }));
      const seconds = Number(fmt({ second: 'numeric' }));
      const day = Number(fmt({ day: 'numeric' }));
      const month = Number(fmt({ month: 'numeric' }));
      const year = Number(fmt({ year: 'numeric' }));
      const dayOfWeek = new Date(now.toLocaleString('en-US', { timeZone: timezone })).getDay();

      return {
        hours: pad(hours),
        minutes: pad(minutes),
        seconds: pad(seconds),
        time: `${pad(hours)}:${pad(minutes)}`,
        date: `${pad(day)}.${pad(month)}.${year}`,
        timestamp: Math.floor(now.getTime() / 1000),
        day: pad(day),
        month: pad(month),
        year,
        dayOfWeek,
      };
    } catch {
      // Invalid timezone — fall through to default
    }
  }

  return {
    hours: pad(now.getHours()),
    minutes: pad(now.getMinutes()),
    seconds: pad(now.getSeconds()),
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
    date: `${pad(now.getDate())}.${pad(now.getMonth() + 1)}.${now.getFullYear()}`,
    timestamp: Math.floor(now.getTime() / 1000),
    day: pad(now.getDate()),
    month: pad(now.getMonth() + 1),
    year: now.getFullYear(),
    dayOfWeek: now.getDay(),
  };
}

/** Every {{placeholder}} of a text: where it starts and what is between the braces. A search, not a regex: one gets slow on many "{{" without an end. */
export function placeholdersOf(text: string): { start: number; inner: string }[] {
  const out: { start: number; inner: string }[] = [];
  let lineStart = 0;
  for (const line of text.split(/(?<=[\n\r\u2028\u2029])/)) { // a placeholder does not go over a line break
    for (let at = 0; ;) {
      const open = line.indexOf('{{', at);
      const close = open < 0 ? -1 : line.indexOf('}}', open + 3);
      if (close < 0) break;
      out.push({ start: lineStart + open, inner: line.slice(open + 2, close) });
      at = close + 2;
    }
    lineStart += line.length;
  }
  return out;
}

export class ExecutionContext {
  private tempVars: Map<string, any> = new Map();
  /** Secret values this run has sent: never written to its log, wherever they turn up (an echoed response, an error). */
  secretValues = new Set<string>();
  private exprParser: Parser;
  /** Channels this execution created while its query client got moved in; see FlowRunner.executeChannelCreate. */
  createdChannels: { cid: string; home: string; clid: string }[] = [];
  /** Set while this execution holds its server's channel-creation lock. */
  releaseChannelLock?: () => void;
  /** Nodes visited so far, against FlowRunner's MAX_NODE_VISITS; carried over a restart. */
  nodeVisits = 0;
  /** When the execution started (its row's startedAt, also after a restart), against FlowRunner.maxRuntimeMs. */
  startedAt = Date.now();
  /** Time spent waiting for Approval decisions (#49): not counted against maxRuntimeMs; carried over a restart. */
  pausedMs = 0;
  /** 0 in the flow the execution belongs to; 1 .. SUBFLOW_MAX_DEPTH inside the subflows it called (#41). */
  depth = 0;
  /** The flow the execution belongs to; a subflow's nodes run under it (it switched off -> the execution is cancelled). */
  rootFlowId: number;
  /** Inside a subflow: when its Call node's time limit ends (ms), checked before each node. */
  deadline?: number;
  /** Inside a subflow: its name (for a test's steps and variables). */
  subflowName?: string;
  run: RunHandle;
  /** The flow's switch "missing variables are errors" (#701); the subflows it calls follow it too. */
  strict = false;
  /** Whether the trigger's events can carry this field: one this event came without is empty, not missing. */
  hasEventField: (name: string) => boolean = () => false;
  /** Which attempt of the current action this is (Retry setting). */
  attempt = 1;
  /** An earlier attempt of the current action may have been carried out, only its answer is missing. */
  answerLost = false;
  /** Who a kick, ban or move was about, by clid, for the attempt after a lost answer: after a kick TeamSpeak cannot say any more (#703). */
  people = new Map<string, { uid: string; nickname: string }>();

  constructor(
    private prisma: PrismaClient,
    public readonly flowId: number,
    public readonly executionId: number,
    public readonly configId: number,
    public readonly sid: number,
    public readonly triggerType: string,
    public readonly eventData: Record<string, string>,
    public readonly timezone?: string,
    /** Set for a flow test: nothing is written, what the run does is recorded here instead. */
    public readonly trace?: FlowTestTrace,
  ) {
    this.rootFlowId = flowId;
    this.run = { flowId, flowName: `#${flowId}`, executionId, abort: new AbortController() };
    // An expression compares and calculates; it defines no functions or variables of its own.
    this.exprParser = new Parser({ operators: { fndef: false, assignment: false } });
    // Register custom functions for expression evaluation
    this.exprParser.functions.contains = (str: string, substr: string) => String(str).includes(String(substr)) ? 1 : 0;
    this.exprParser.functions.startsWith = (str: string, prefix: string) => String(str).startsWith(String(prefix)) ? 1 : 0;
    this.exprParser.functions.endsWith = (str: string, suffix: string) => String(str).endsWith(String(suffix)) ? 1 : 0;
    this.exprParser.functions.lower = (str: string) => String(str).toLowerCase();
    this.exprParser.functions.upper = (str: string) => String(str).toUpperCase();
    this.exprParser.functions.length = (str: string) => String(str).length;
    this.exprParser.functions.split = (str: string, sep: string, index: number) => {
      const parts = String(str).split(String(sep));
      return parts[index] ?? '';
    };
    // Exact comma-list membership - unlike contains(), doesn't false-match group
    // "1" against "10"/"21"/etc. (contains() does raw substring matching, which
    // is fine for names/text but wrong for numeric IDs in a comma-separated list).
    this.exprParser.functions.hasGroup = (clientGroupsCsv: string, groupId: string) =>
      commaListHasExact(clientGroupsCsv, groupId) ? 1 : 0;
    // Array-aware count, for checking whether a stored WebQuery result (e.g.
    // via `storeAs`) found anything - length() above is string-only and
    // would wrongly stringify an array of objects instead of counting rows.
    this.exprParser.functions.count = (value: unknown) =>
      Array.isArray(value) ? value.length : String(value ?? '').length;
  }

  private applyFilter(value: string, filter: string): string {
    switch (filter) {
      case 'uptime': {
        const totalSec = Number.parseInt(value, 10) || 0;
        const d = Math.floor(totalSec / 86400);
        const h = Math.floor((totalSec % 86400) / 3600);
        const m = Math.floor((totalSec % 3600) / 60);
        const parts: string[] = [];
        if (d > 0) parts.push(`${d}d`);
        if (h > 0 || d > 0) parts.push(`${h}h`);
        parts.push(`${m}m`);
        return parts.join(' ');
      }
      case 'round': return String(Math.round(Number.parseFloat(value) || 0));
      case 'floor': return String(Math.floor(Number.parseFloat(value) || 0));
      default: return value;
    }
  }

  /** With the flow's switch on, a variable that does not exist ends the run; else it reads as empty, as ever. */
  private missing(name: string, why: string): void {
    if (!this.strict) return;
    const node = this.run.node;
    throw new MissingVariableError(`Missing variable ${name} at node '${node?.data.label || node?.id || '?'}'${this.subflowName ? ` of subflow '${this.subflowName}'` : ''}: ${why}`);
  }

  private missingEvent(field: string): void {
    if (this.eventData[field] === undefined && !this.hasEventField(field)) this.missing(`event.${field}`, `the trigger has no field '${field}'`);
  }

  /** A field of the event that an action uses by itself, without a placeholder. */
  eventField(field: string): string | undefined {
    this.missingEvent(field);
    return this.eventData[field];
  }

  /** The strict check for a temp variable a node reads by its name (a placeholder's first part, a Loop's list). */
  requireTemp(name: string): void {
    if (!this.tempVars.has(name) && !OPTIONAL_TEMPS.has(name)) this.missing(`temp.${name}`, 'nothing in this run has set it');
  }

  /** Marks an output as set although its action had nothing to say, so reading it is no missing variable. */
  declareTemp(name: string): void {
    if (!this.tempVars.has(name)) this.tempVars.set(name, undefined);
  }

  async resolveTemplate(template: string): Promise<string> {
    if (!template || !template.includes('{{')) return template;

    let result = '';
    let last = 0;

    for (const { start, inner } of placeholdersOf(template)) {
      const raw = inner.trim();
      // Support pipe filters: {{path|filter}}
      const pipeIdx = raw.indexOf('|');
      const path = pipeIdx >= 0 ? raw.substring(0, pipeIdx).trim() : raw;
      const filter = pipeIdx >= 0 ? raw.substring(pipeIdx + 1).trim() : null;
      let value = '';

      if (path.startsWith('event.')) {
        const key = path.substring(6);
        // Support nested access: event.webhook_body.test → parse webhook_body as JSON, access .test
        if (this.eventData[key] !== undefined) {
          value = this.eventData[key];
        } else {
          this.missingEvent(key.split('.', 1)[0]);
          const firstDot = key.indexOf('.');
          if (firstDot > 0) {
            const topKey = key.substring(0, firstDot);
            const rest = key.substring(firstDot + 1);
            const topVal = this.eventData[topKey];
            if (topVal) {
              try {
                const parsed = JSON.parse(topVal);
                const resolved = resolveDotPath(parsed, rest);
                value = resolved != null ? String(resolved) : '';
              } catch {
                value = '';
              }
            }
          }
        }
      } else if (path.startsWith('var.')) {
        const name = path.substring(4);
        value = await this.getVariable(name);
      } else if (path.startsWith('global.')) {
        value = await this.getVariable(path.substring(7), 'global');
      } else if (path.startsWith('temp.')) {
        const dotPath = path.substring(5);
        // Support nested access: temp.server.virtualserver_clientsonline
        const firstDot = dotPath.indexOf('.');
        this.requireTemp(dotPath.split('.', 1)[0]);
        if (firstDot === -1) {
          const raw = this.tempVars.get(dotPath);
          // If value is an object/array, serialize as JSON so {{temp.apiResult}} returns valid JSON text
          value = raw == null ? '' : (typeof raw === 'object' ? JSON.stringify(raw) : String(raw));
        } else {
          const topKey = dotPath.substring(0, firstDot);
          const rest = dotPath.substring(firstDot + 1);
          let topVal = this.tempVars.get(topKey);
          // If stored as JSON string (e.g. from HTTP response), parse it for dot access
          if (typeof topVal === 'string') {
            try { topVal = JSON.parse(topVal); } catch { /* not JSON */ }
          }
          const resolved = resolveDotPath(topVal, rest);
          value = resolved != null ? String(resolved) : '';
        }
      } else if (path.startsWith('time.')) {
        const key = path.substring(5);
        const tv = getTimeValues(this.timezone);
        if (tv[key] == null) this.missing(path, 'there is no such time value');
        value = tv[key] != null ? String(tv[key]) : '';
      } else if (path.startsWith('exec.')) {
        const key = path.substring(5);
        switch (key) {
          case 'flowId': value = String(this.flowId); break;
          case 'executionId': value = String(this.executionId); break;
          case 'configId': value = String(this.configId); break;
          case 'sid': value = String(this.sid); break;
          case 'triggerType': value = this.triggerType; break;
          default: this.missing(path, 'there is no such value'); value = '';
        }
      } else {
        this.missing(path, 'a placeholder starts with event., var., global., temp., time. or exec.');
      }

      if (filter) value = this.applyFilter(value, filter);
      this.trace?.placeholder(raw, value);
      result += template.slice(last, start) + value;
      last = start + inner.length + 4;
    }

    return result + template.slice(last);
  }

  async evaluateCondition(expression: string): Promise<boolean> {
    try {
      const scope = await this.buildExpressionScope(/\bglobal\./.test(expression));
      const result = this.exprParser.evaluate(expression, scope);
      return !!result;
    } catch (err: any) {
      if (err instanceof MissingVariableError) throw err;
      const unknown = /^undefined variable: (.+)$/.exec(err.message)?.[1];
      if (unknown) this.missing(unknown, 'a name in an expression starts with event., var., global., temp. or time.');
      console.warn(`[ExecutionContext] Expression evaluation failed: "${expression}" — ${err.message}`);
      if (this.trace?.step) this.trace.step.conditionError = err.message;
      return false;
    }
  }

  /** The stored variable (a test's own writes first), or null when there is none yet. */
  /**
   * A test's name for a variable, as its report shows it: a global one as "global.<name>", one of a called
   * subflow as "<subflow> › <name>", so the subflow's variables never mix with the tested flow's.
   */
  private traceKey(name: string, scope: VariableScope): string {
    return scope === 'global' ? `global.${name}` : this.subflowName ? `${this.subflowName} › ${name}` : name;
  }

  private async readVariable(name: string, scope: VariableScope): Promise<{ value: string; type: VariableType } | null> {
    // A test keeps its writes in the trace (see traceKey).
    const key = this.traceKey(name, scope);
    const written = this.trace?.vars.get(key);
    if (written !== undefined) return { value: written, type: this.trace!.varTypes.get(key) ?? 'text' };
    const record = scope === 'global'
      ? await this.prisma.globalVariable.findFirst({ where: { serverConfigId: this.configId, virtualServerId: this.sid, name } })
      : await this.prisma.botVariable.findFirst({ where: { flowId: this.flowId, name, scope: 'flow' } });
    return record ? { value: record.value, type: asVariableType(record.type) } : null;
  }

  /** A stored variable a node names; use storedVariable for what an action keeps for itself. */
  async getVariable(name: string, scope: VariableScope = 'flow'): Promise<string> {
    const row = await this.readVariable(name, scope);
    if (!row) this.missing(`${scope === 'global' ? 'global' : 'var'}.${name}`, scope === 'global' ? 'the virtual server has no such global variable' : 'the flow has no such variable');
    return row?.value ?? '';
  }

  /** An action's own bookkeeping: '' before its first run, whatever the switch for missing variables says. */
  async storedVariable(name: string): Promise<string> {
    return (await this.readVariable(name, 'flow'))?.value ?? '';
  }

  /** Sets a variable; with a type check when the variable (or the writing node) has a type other than text. */
  async setVariable(name: string, value: string, scope: VariableScope = 'flow', nodeType?: VariableType): Promise<string> {
    return this.updateVariable(name, (_current, type) => checkedValue(name, value, type), scope, nodeType);
  }

  /**
   * Read, change and write one variable with no other write to it in between (see withVariableLock),
   * so two runs counting up at once both count. `change` gets the current value and the type in force
   * and may throw VariableTypeError. That type: a flow variable takes the writing node's type (none
   * given: the stored one); a global one keeps its stored type, the node's applies only when this write
   * creates it. Returns the new value.
   */
  async updateVariable(
    name: string, change: (current: string, type: VariableType) => string, scope: VariableScope = 'flow', nodeType?: VariableType,
  ): Promise<string> {
    const run = async () => {
      const row = await this.readVariable(name, scope);
      const type = scope === 'global' ? (row?.type ?? nodeType ?? 'text') : (nodeType ?? row?.type ?? 'text');
      const next = change(row?.value ?? '', type);
      if (this.trace) {
        this.trace.setVariable(this.traceKey(name, scope), row?.value ?? '', next, type);
        return next;
      }
      if (scope === 'global') {
        await this.prisma.globalVariable.upsert({
          where: { serverConfigId_virtualServerId_name: { serverConfigId: this.configId, virtualServerId: this.sid, name } },
          create: { serverConfigId: this.configId, virtualServerId: this.sid, name, value: next, type },
          update: { value: next },
        });
        return next;
      }
      const existing = await this.prisma.botVariable.findFirst({ where: { flowId: this.flowId, name, scope: 'flow' } });
      if (existing) {
        await this.prisma.botVariable.update({ where: { id: existing.id }, data: { value: next, type } });
      } else {
        await this.prisma.botVariable.create({ data: { flowId: this.flowId, name, value: next, scope: 'flow', type } });
      }
      return next;
    };
    if (this.trace) return run();
    const key = scope === 'global' ? globalVariableLockKey(this.configId, this.sid, name) : `flow:${this.flowId}:${name}`;
    return withVariableLock(key, run);
  }

  async incrementVariable(name: string, amount: string, scope: VariableScope = 'flow', nodeType?: VariableType): Promise<string> {
    return this.updateVariable(name, (current, type) => {
      // Text keeps the old, forgiving rule: what is not a number counts as 0.
      if (type === 'text') return String((Number.parseFloat(current) || 0) + (Number.parseFloat(amount) || 0));
      if (type !== 'number') throw new VariableTypeError(`Variable '${name}' is ${type}: only a number can be increased`);
      const by = amount.trim() === '' ? Number.NaN : Number(amount);
      if (!Number.isFinite(by)) throw new VariableTypeError(`Variable '${name}' (number): expected a number to add, got ${JSON.stringify(amount)}`);
      return String((Number(current) || 0) + by);
    }, scope, nodeType);
  }

  async appendVariable(name: string, value: string, scope: VariableScope = 'flow', nodeType?: VariableType): Promise<string> {
    return this.updateVariable(name, (current, type) => {
      if (type === 'text') return current + value;
      if (type === 'list') return JSON.stringify([...storedList(name, current), value]);
      throw new VariableTypeError(`Variable '${name}' is ${type}: only text and lists can be appended to`);
    }, scope, nodeType);
  }

  /**
   * The context a called subflow runs in: its own flow (var.*), its parameters as event.*, a fresh temp.*; the
   * same execution (row, log, trace, start time, secrets, created channels). The caller takes back the node
   * count and the channel lock with adoptFromSubflow.
   */
  forSubflow(subflowId: number, name: string, params: Record<string, string>, deadline: number): ExecutionContext {
    const child = new ExecutionContext(this.prisma, subflowId, this.executionId, this.configId, this.sid, 'subflow', params, this.timezone, this.trace);
    child.subflowName = name;
    child.depth = this.depth + 1;
    child.rootFlowId = this.rootFlowId;
    child.deadline = Math.min(deadline, this.deadline ?? Infinity);
    child.startedAt = this.startedAt;
    child.pausedMs = this.pausedMs;
    child.nodeVisits = this.nodeVisits;
    child.secretValues = this.secretValues;
    child.createdChannels = this.createdChannels;
    child.releaseChannelLock = this.releaseChannelLock;
    child.run = this.run;
    child.strict = this.strict;
    return child;
  }

  adoptFromSubflow(child: ExecutionContext): void {
    this.nodeVisits = child.nodeVisits;
    this.releaseChannelLock = child.releaseChannelLock;
  }

  setTemp(name: string, value: any): void {
    this.tempVars.set(name, value);
    this.trace?.tempSet(name);
  }

  get temps(): ReadonlyMap<string, any> {
    return this.tempVars;
  }

  getTemp(name: string): any {
    return this.tempVars.get(name);
  }

  /** What a waiting execution keeps in the database so a restart can go on with it (see FlowRunner's Delay). */
  saveState(): string {
    // undefined would come back as null; the name alone comes back as undefined, set but empty (see declareTemp).
    const temp = [...this.tempVars].map(([name, value]) => (value === undefined ? [name] : [name, value]));
    return JSON.stringify({ temp, nodeVisits: this.nodeVisits, timezone: this.timezone, pausedMs: this.pausedMs });
  }

  restoreState(state: { temp?: [string, any][]; nodeVisits?: number; pausedMs?: number }): void {
    this.tempVars = new Map(state.temp ?? []);
    this.nodeVisits = state.nodeVisits ?? 0;
    this.pausedMs = state.pausedMs ?? 0;
  }

  private async buildExpressionScope(withGlobals: boolean): Promise<Record<string, any>> {
    // Build event namespace
    const event: Record<string, any> = {};
    for (const [key, val] of Object.entries(this.eventData)) {
      // Try to convert numeric strings to numbers for expression evaluation
      const num = Number(val);
      event[key] = Number.isNaN(num) ? val : num;
    }

    // Build var namespace from DB
    const varRecords = await this.prisma.botVariable.findMany({
      where: { flowId: this.flowId, scope: 'flow' },
    });
    // Read only when the expression names one: most conditions do not, and it saves a query each.
    const globalRecords = withGlobals
      ? await this.prisma.globalVariable.findMany({ where: { serverConfigId: this.configId, virtualServerId: this.sid } })
      : [];
    const vars: Record<string, any> = {};
    const global: Record<string, any> = {};
    for (const { name, value, type } of varRecords) vars[name] = typedVariableValue(value, asVariableType(type));
    for (const { name, value, type } of globalRecords) global[name] = typedVariableValue(value, asVariableType(type));
    for (const [name, value] of this.trace?.vars ?? []) {
      const typed = typedVariableValue(value, this.trace!.varTypes.get(name) ?? 'text');
      // What this test wrote to the variables of this flow or subflow, see traceKey.
      const own = this.subflowName ? `${this.subflowName} › ` : '';
      if (name.startsWith('global.')) global[name.substring(7)] = typed;
      else if (name.startsWith(own)) vars[name.substring(own.length)] = typed;
    }

    // Build temp namespace
    const temp: Record<string, any> = {};
    for (const [key, val] of this.tempVars.entries()) {
      temp[key] = val;
    }

    // Build time namespace
    const tv = getTimeValues(this.timezone);
    const time: Record<string, any> = {};
    for (const [k, v] of Object.entries(tv)) {
      const num = Number(v);
      time[k] = Number.isNaN(num) ? v : num;
    }

    if (!this.strict) return { event, var: vars, global, temp, time };
    // Asked only for what the expression really reads: the part behind a false 'and' does not count.
    const watch = (values: Record<string, any>, check: (name: string) => void) => new Proxy(values, {
      get: (target, name) => {
        if (typeof name === 'string' && !Object.hasOwn(target, name)) check(name);
        return Reflect.get(target, name);
      },
    });
    return {
      event: watch(event, (n) => this.missingEvent(n)),
      var: watch(vars, (n) => this.missing(`var.${n}`, 'the flow has no such variable')),
      global: watch(global, (n) => this.missing(`global.${n}`, 'the virtual server has no such global variable')),
      temp: watch(temp, (n) => this.requireTemp(n)),
      time: watch(time, (n) => this.missing(`time.${n}`, 'there is no such time value')),
    };
  }
}
