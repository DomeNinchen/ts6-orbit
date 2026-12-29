// Finding a server group, channel group or channel id in stored settings and bot flows, and putting
// another id in its place: after a restore the object has a new one (#702).
import { flowNodeIds } from './flow-template.js';

export type IdPlaceType = 'servergroup' | 'channelgroup' | 'channel';

function parentOf(value: any, path: string): { parent: any; last: string } {
  const parts = path.split('.');
  const last = parts.pop()!;
  return { parent: parts.reduce((v, p) => v?.[p], value), last };
}

/** The ids at `path`: one id, a list ([1, 2] or "1,2"), or rows with the id under `rowKey`. */
export function idsAt(value: unknown, path: string, rowKey?: string): number[] {
  const { parent, last } = parentOf(value, path);
  const at = parent?.[last];
  const list = Array.isArray(at) ? at : typeof at === 'string' ? at.split(',') : at === undefined || at === null ? [] : [at];
  return list.map((x) => Number(rowKey ? x?.[rowKey] : x));
}

/** Puts `to` in the place of `from`, keeping text as text. False, and nothing changed, when `to` is there already. */
export function swapIdAt(value: unknown, path: string, from: number, to: number, rowKey?: string): boolean {
  if (idsAt(value, path, rowKey).includes(to)) return false;
  const { parent, last } = parentOf(value, path);
  const swap = (x: unknown): unknown => (Number(x) !== from ? x : typeof x === 'string' ? String(to) : to);
  const one = (x: any) => (rowKey ? { ...x, [rowKey]: swap(x?.[rowKey]) } : swap(x));
  const at = parent[last];
  parent[last] = Array.isArray(at) ? at.map(one) : typeof at === 'string' ? at.split(',').map((x) => swap(x.trim())).join(',') : one(at);
  return true;
}

/** A place in a flow. `path` leads there from the flow data. */
export interface FlowIdPlace {
  /** The node's id, or 'template' for the filled-in form of the built-in template. */
  nodeId: string;
  /** The node's label, or the template's id. */
  node: string;
  field: string;
  path: string;
  /** rows: a JSON text of { groupId } rows; condition: an expression; command: a WebQuery command with its parameters. */
  form?: 'rows' | 'condition' | 'command';
  /** The number also stands in the condition in a way that may mean something else. */
  byHand?: true;
}

/** The event fields holding an id, as constants/event-fields.ts lists them. */
const EVENT_FILTERS: Record<IdPlaceType, readonly string[]> = {
  channel: ['ctid', 'cfid', 'cid', 'cpid', 'order', 'channel_order'], servergroup: ['sgid', 'client_servergroups'], channelgroup: ['cgid', 'client_channel_group_id'],
};

/** Command parameters holding an id; `order` and `channel_order` name the channel above. */
const COMMAND_PARAMS: Record<IdPlaceType, string> = { channel: 'cid|cpid|order|channel_order', servergroup: 'sgid|ssgid|tsgid', channelgroup: 'cgid|scgid|tcgid' };
const commandPattern = (type: IdPlaceType, id: number) => new RegExp(`(\\s(?:${COMMAND_PARAMS[type]})=)${id}(?!\\S)`, 'g');
/** The sorting parameters are no field of their own in the editor, but a flow made elsewhere may have them. */
const ORDER_PARAMS = ['params.order', 'params.channel_order'];

/** The settings of the built-in templates are all text; their names say what an id is of. */
const TEMPLATE_KEY = (type: IdPlaceType, key: string) => (key === 'channelAdminGroupId' ? type === 'channelgroup'
  : type === 'channel' ? /channelIds?\d?$/i.test(key) : type === 'servergroup' && /groupIds?\d?$/i.test(key));

/** How a condition names an id beyond doubt: `event.ctid == 12`, `hasGroup(event.client_servergroups,'12')`. */
const conditionPattern = (type: IdPlaceType, id: number): RegExp => (type === 'servergroup'
  ? new RegExp(`((?:hasGroup|contains)\\([^(),]*servergroups\\s*,\\s*['"]?|\\bsgid\\s*(?:==|!=)\\s*['"]?)${id}(?![\\w.])`, 'g')
  : type === 'channelgroup'
    ? new RegExp(`(\\b(?:cgid|client_channel_group_id)\\s*(?:==|!=)\\s*['"]?)${id}(?![\\w.])`, 'g')
    : new RegExp(`(\\b(?:ctid|cfid|cid|cpid|pid)\\s*(?:==|!=)\\s*['"]?)${id}(?![\\w.])`, 'g'));
/** Words that make another mention of the number worth a look by hand. */
const CONDITION_ABOUT: Record<IdPlaceType, RegExp> = { servergroup: /servergroup|\bsgid\b/, channelgroup: /channel_group|\bcgid\b/, channel: /\b(ctid|cfid|cid|cpid|pid)\b/ };

/** Every place of a flow that names this id. Free text (messages, web addresses) is not searched. */
export function flowIdPlaces(flowData: any, type: IdPlaceType, id: number): FlowIdPlace[] {
  const nodes: any[] = Array.isArray(flowData?.nodes) ? flowData.nodes : [];
  const out: FlowIdPlace[] = [];
  const index = new Map(nodes.map((n, i) => [String(n?.id), i]));
  for (const c of flowNodeIds(nodes)) {
    if (c.type === type && c.value.split(',').includes(String(id))) out.push({ nodeId: c.node, node: c.nodeLabel, field: c.field, path: `nodes.${index.get(c.node)}.config.${c.field}` });
  }
  nodes.forEach((n, i) => {
    const config = n?.config ?? {};
    const add = (field: string, more: Partial<FlowIdPlace> = {}) => out.push({ nodeId: String(n.id), node: n.label || n.type, field, path: `nodes.${i}.config.${field}`, ...more });
    if (n?.type === 'trigger_event') {
      for (const key of EVENT_FILTERS[type]) if (idsAt(config, `filters.${key}`).includes(id)) add(`filters.${key}`);
    }
    if (n?.type === 'action_webquery' && commandPattern(type, id).test(String(config.command ?? ''))) add('command', { form: 'command' });
    if (type === 'channel' && ['action_webquery', 'action_channelCreate', 'action_channelEdit'].includes(n?.type)) {
      for (const field of ORDER_PARAMS) if (idsAt(config, field).includes(id)) add(field);
    }
    if (n?.type === 'action_rankCheck' && type === 'servergroup' && rankRows(config.ranks)?.some((r) => Number(r?.groupId) === id)) add('ranks', { form: 'rows' });
    const conditions: Array<[string, unknown]> = n?.type === 'condition' ? [['expression', config.expression]]
      : n?.type === 'switch' && Array.isArray(config.cases) ? config.cases.map((e: unknown, k: number): [string, unknown] => [`cases.${k}`, e]) : [];
    for (const [field, text] of conditions) {
      if (typeof text !== 'string') continue;
      const sure = text.match(conditionPattern(type, id))?.length ?? 0;
      const all = text.match(new RegExp(`(?<![\\w.])${id}(?![\\w.])`, 'g'))?.length ?? 0;
      if (sure || (all && CONDITION_ABOUT[type].test(text))) add(field, { form: 'condition', ...(all > sure ? { byHand: true as const } : {}) });
    }
  });
  // The form the template was filled in with: building the flow from it again must not bring the old id back.
  for (const [key, text] of Object.entries(flowData?.template?.config ?? {})) {
    const rows = key === 'ranks' && type === 'servergroup' && rankRows(text)?.some((r) => Number(r?.groupId) === id);
    if (rows || (TEMPLATE_KEY(type, key) && idsAt(flowData, `template.config.${key}`).includes(id))) {
      out.push({ nodeId: 'template', node: String(flowData.template.id ?? ''), field: key, path: `template.config.${key}`, ...(rows ? { form: 'rows' as const } : {}) });
    }
  }
  return out;
}

/** Puts another id in every place of a flow that surely names one of `ids`. */
export function switchFlowIds(flowData: unknown, type: IdPlaceType, ids: ReadonlyMap<number, number>): void {
  for (const n of new Set(JSON.stringify(flowData).match(/\d+/g))) {
    const to = ids.get(Number(n));
    if (to !== undefined) for (const place of flowIdPlaces(flowData, type, Number(n))) switchFlowId(flowData, place, type, Number(n), to);
  }
}

function rankRows(text: unknown): any[] | null {
  try {
    const rows = JSON.parse(String(text));
    return Array.isArray(rows) ? rows : null;
  } catch { return null; }
}

/** Switches one place of a flow. False, and nothing changed, when the new id is there already. */
export function switchFlowId(flowData: unknown, place: FlowIdPlace, type: IdPlaceType, from: number, to: number): boolean {
  if (!place.form) return swapIdAt(flowData, place.path, from, to);
  const { parent, last } = parentOf(flowData, place.path);
  if (place.form === 'rows') {
    const box = { rows: rankRows(parent[last]) };
    if (!swapIdAt(box, 'rows', from, to, 'groupId')) return false;
    parent[last] = JSON.stringify(box.rows);
    return true;
  }
  const pattern = place.form === 'command' ? commandPattern : conditionPattern;
  if (pattern(type, to).test(parent[last])) return false;
  parent[last] = String(parent[last]).replace(pattern(type, from), (_all, before: string) => `${before}${to}`);
  return true;
}
