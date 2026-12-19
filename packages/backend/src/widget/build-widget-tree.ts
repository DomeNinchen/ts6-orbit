import { CHANNEL_TREE_IDLE_MINUTES_DEFAULT, type WidgetChannelNode, type WidgetClient, type WidgetFaqEntry } from '@ts6/common';

const LINE_SPACERS: Record<string, WidgetChannelNode['spacerType']> = {
  '___': 'line', '---': 'dashline', '...': 'dotline',
  // shortcut: TS6 draws these as dash-dot lines; CSS borders have no dash-dot, so they show dashed
  '-.-': 'dashline', '-..': 'dashline',
};

/**
 * Spacer rules of the TeamSpeak 6 client (client_ui main.js): a permanent top-level channel named
 * [<prefix>spacer<anything>]<text>. Prefix c/r/l aligns, a name starting with [* repeats the text
 * across the row, and ___ --- ... -.- -.. draw a line instead of text.
 */
export function parseSpacerInfo(name: string, topLevelPermanent: boolean): { isSpacer: boolean; spacerType: WidgetChannelNode['spacerType']; spacerText: string } {
  const match = topLevelPermanent ? name.match(/^\[([^\]]*)spacer[^\]]*\](.*)$/s) : null;
  if (!match) return { isSpacer: false, spacerType: 'none', spacerText: '' };

  const prefix = match[1];
  const text = match[2];
  let spacerType: WidgetChannelNode['spacerType'];
  if (text === '') spacerType = 'none';
  else if (LINE_SPACERS[text]) spacerType = LINE_SPACERS[text];
  else if (name.startsWith('[*')) spacerType = 'repeat';
  else if (prefix === 'c') spacerType = 'center';
  else if (prefix === 'r') spacerType = 'right';
  else spacerType = 'left';

  return { isSpacer: true, spacerType, spacerText: text };
}

/**
 * The channels a widget may show (#555). With "selected", a channel is shown only when it and every
 * channel above it are in the list - so a channel created later, or a child of a hidden channel,
 * never reaches a public answer until it is picked. Everything else uses this set: the tree, the
 * clients and the online count, all before the data is cached.
 */
export function visibleChannelIds(channels: any[], visibility: string, selected: number[]): Set<number> {
  const parentOf = new Map<number, number>(channels.map((ch) => [Number(ch.cid), Number(ch.pid)]));
  if (visibility !== 'selected') return new Set(parentOf.keys());
  const picked = new Set(selected);
  const shown = new Set<number>();
  for (const cid of parentOf.keys()) {
    let cur: number | undefined = cid;
    let ok = true;
    // A parent missing from the list (or a loop) counts as hidden; the bound stops a broken list.
    for (let hops = 0; cur !== 0; hops++) {
      if (cur === undefined || !picked.has(cur) || hops > parentOf.size) { ok = false; break; }
      cur = parentOf.get(cur);
    }
    if (ok) shown.add(cid);
  }
  return shown;
}

/** The stored channel selection (a JSON array of cids); anything unreadable selects nothing. */
export function parseChannelList(stored: string): number[] {
  try {
    const list = JSON.parse(stored);
    return Array.isArray(list) ? list.filter((cid) => Number.isSafeInteger(cid) && cid > 0) : [];
  } catch {
    return [];
  }
}

/** The stored FAQ (a JSON array of { question, answer }); anything unreadable is dropped. */
export function parseFaq(stored: string): WidgetFaqEntry[] {
  try {
    const list = JSON.parse(stored);
    return Array.isArray(list)
      ? list.filter((e) => typeof e?.question === 'string' && typeof e?.answer === 'string').map((e) => ({ question: e.question, answer: e.answer }))
      : [];
  } catch {
    return [];
  }
}

function hasClients(node: WidgetChannelNode): boolean {
  if (node.clients.length > 0) return true;
  return node.children.some(hasClients);
}

export function buildWidgetTree(
  channels: any[],
  clients: any[],
  maxDepth: number,
  showClients: boolean,
  hideEmptyChannels: boolean = false,
  /** For the public page: the server groups (with an icon) a client may show; undefined = no groups at all. */
  iconGroups?: Set<number>,
): WidgetChannelNode[] {
  // Group human clients by channel
  const clientsByChannel = new Map<number, WidgetClient[]>();
  if (showClients) {
    for (const c of clients) {
      if (String(c.client_type) !== '0') continue;
      const cid = Number(c.cid);
      if (!clientsByChannel.has(cid)) clientsByChannel.set(cid, []);
      // Only these fields leave the server: never the unique ID, IP address or client version.
      const client: WidgetClient = {
        clid: Number(c.clid),
        nickname: String(c.client_nickname || '?'),
        isAway: Number(c.client_away) === 1,
        isMuted: Number(c.client_input_muted) === 1,
      };
      if (iconGroups) {
        // Only "idle or not" leaves the server, never the idle time itself (#592); same rule as the dashboard tree.
        client.isIdle = !client.isAway && Number(c.client_idle_time) >= CHANNEL_TREE_IDLE_MINUTES_DEFAULT * 60_000;
        client.groups = String(c.client_servergroups ?? '').split(',').map(Number).filter((sgid) => iconGroups.has(sgid));
      }
      clientsByChannel.get(cid)!.push(client);
    }
  }

  // Build flat map
  const map = new Map<number, WidgetChannelNode>();
  const roots: WidgetChannelNode[] = [];

  for (const ch of channels) {
    const cid = Number(ch.cid);
    const name = String(ch.channel_name || '');
    const spacer = parseSpacerInfo(name, Number(ch.pid) === 0 && Number(ch.channel_flag_permanent) === 1);

    map.set(cid, {
      cid,
      name,
      hasPassword: Number(ch.channel_flag_password) === 1,
      isspacer: spacer.isSpacer,
      spacerType: spacer.spacerType,
      spacerText: spacer.spacerText,
      clients: clientsByChannel.get(cid) ?? [],
      children: [],
    });
  }

  // Link parents
  for (const ch of channels) {
    const cid = Number(ch.cid);
    const pid = Number(ch.pid);
    const node = map.get(cid)!;
    if (pid === 0) {
      roots.push(node);
    } else {
      map.get(pid)?.children.push(node);
    }
  }

  // Prune depth
  function pruneDepth(nodes: WidgetChannelNode[], depth: number): WidgetChannelNode[] {
    if (depth >= maxDepth) return nodes.map(n => ({ ...n, children: [] }));
    return nodes.map(n => ({ ...n, children: pruneDepth(n.children, depth + 1) }));
  }

  let result = pruneDepth(roots, 0);

  // Filter empty channels (keep spacers always visible)
  if (hideEmptyChannels) {
    function filterEmpty(nodes: WidgetChannelNode[]): WidgetChannelNode[] {
      return nodes
        .map(n => ({ ...n, children: filterEmpty(n.children) }))
        .filter(n => n.isspacer || hasClients(n));
    }
    result = filterEmpty(result);
  }

  return result;
}
