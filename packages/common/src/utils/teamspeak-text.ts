import { channelBannerFile } from './channel-banner.js';

/**
 * Reads a channel description, topic or welcome message the way the TeamSpeak 6 client shows it
 * (measured with 6.0.0-beta5.3, #707): its BBCode tags plus the usual Markdown. It only yields this
 * tree, never HTML, so anything the client does not know stays text here too. An inline tag has to
 * close on the line it opened on. Left out: Markdown tables and :emoji: names.
 */
export type TsTextWrap = 'bold' | 'italic' | 'underline' | 'strike' | 'mark' | 'insert' | 'spoiler' | 'sup' | 'sub' | 'left' | 'center' | 'right';

export type TsInline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: TsTextWrap; children: TsInline[] }
  /** href null: an address the client does not open. */
  | { type: 'link'; href: string | null; children: TsInline[] }
  | { type: 'color'; color: string; children: TsInline[] }
  /** step: -3 to 4 */
  | { type: 'size'; step: number; children: TsInline[] }
  /** A file in a channel of the same server. */
  | { type: 'image'; cid: number; path: string; width?: number; height?: number };

export type TsBlock =
  | { type: 'line'; content: TsInline[] }
  | { type: 'heading'; level: number; content: TsInline[] }
  | { type: 'list'; ordered: boolean; start: number; items: { done?: boolean; content: TsInline[] }[] }
  | { type: 'quote'; blocks: TsBlock[] }
  | { type: 'code'; text: string }
  | { type: 'align'; align: 'left' | 'center' | 'right'; blocks: TsBlock[] }
  | { type: 'rule' };

const TAG_WRAPS: Record<string, TsTextWrap> = { b: 'bold', i: 'italic', u: 'underline', s: 'strike', left: 'left', center: 'center', right: 'right' };
const MARKS: [string, TsTextWrap][] = [
  ['**', 'bold'], ['__', 'bold'], ['~~', 'strike'], ['==', 'mark'], ['++', 'insert'], ['||', 'spoiler'],
  ['*', 'italic'], ['_', 'italic'], ['^', 'sup'], ['~', 'sub'],
];
const COLOR = /^(?:[a-z]{3,20}|#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\))$/i;
const SAFE_HREF = /^(?:https?:\/\/|mailto:|ts3server:)[^\s<>"]+$/i;
const OPEN_TAG = /^\[(b|i|u|s|left|center|right|url|img|color|size)(?:=([^\]\n]*)|\s([^\]\n]*))?\]/i;
const LETTER = /[\p{L}\p{N}_]/u;
// An address in running text: an ASCII host, then a path (a query without one is not part of it).
const BARE = /^(?:https?:\/\/|www\.)[\w-]+(?:\.[\w-]+)*(?::\d+)?(?![\p{L}\p{N}])(?:\/[^\s<]*)?/iu;

/** Deeper nesting stays text, so a hostile text cannot exhaust the stack. */
const MAX_DEPTH = 12;

/** Where the tag opened before `from` closes, or -1; the same tag inside it counts. */
function closingTag(text: string, tag: string, from: number): number {
  // A bracket ends the search for the end of a tag, or a text full of open tags takes seconds.
  const either = new RegExp(`\\[(?:(/)${tag}|${tag}(?:[=\\s][^[\\]]*)?)\\]`, 'gi');
  either.lastIndex = from;
  let depth = 1;
  for (let m = either.exec(text); m; m = either.exec(text)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return m.index;
  }
  return -1;
}

function imageOf(address: string, size: string): TsInline | null {
  const file = channelBannerFile(address);
  if (!file) return null; // the client loads pictures from the server's own channels only
  const [, w, h] = /^(\d{1,4})x(\d{1,4})$/.exec(size) ?? [];
  const width = Number(w ?? /\bwidth=(\d{1,4})\b/.exec(size)?.[1]) || undefined;
  const height = Number(h ?? /\bheight=(\d{1,4})\b/.exec(size)?.[1]) || undefined;
  return { type: 'image', ...file, ...(width && { width }), ...(height && { height }) };
}

/** The same nodes without links: a link cannot hold another one. */
const unlink = (nodes: TsInline[]): TsInline[] => nodes.flatMap((n) => {
  if (n.type === 'link') return unlink(n.children);
  return 'children' in n ? [{ ...n, children: unlink(n.children) }] : [n];
});

function linkTo(address: string, children: TsInline[]): TsInline {
  // Without a scheme the client opens it over https.
  const href = /^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+(?:[/?#]|$)/u.test(address) ? `https://${address}` : address;
  return { type: 'link', href: SAFE_HREF.test(href) ? href : null, children: unlink(children) };
}

/** The BBCode element at the start of `text`, or null when it is not one the client shows. */
function readTag(text: string, depth: number): { nodes: TsInline[]; length: number } | null {
  const open = OPEN_TAG.exec(text);
  if (!open) return null;
  const tag = open[1].toLowerCase();
  const value = (open[2] ?? open[3] ?? '').trim();
  const end = closingTag(text, tag, open[0].length);
  if (end < 0) return null;
  const inner = text.slice(open[0].length, end);
  const length = end + tag.length + 3;
  if (tag === 'img') {
    const image = imageOf(inner, value);
    return { nodes: [image ?? { type: 'text', text: text.slice(0, length) }], length };
  }
  if (tag === 'url') {
    if (!value) return { nodes: [linkTo(inner.trim(), [{ type: 'text', text: inner }])], length };
    // An address inside keeps its own target, as in the client.
    return { nodes: parseTsInline(inner, depth + 1).map((n) => (n.type === 'link' ? n : linkTo(value, [n]))), length };
  }
  const children = parseTsInline(inner, depth + 1);
  if (tag === 'color') return { nodes: COLOR.test(value) ? [{ type: 'color', color: value, children }] : children, length };
  if (tag === 'size') return { nodes: /^(?:\+[1-4]|-[1-3])$/.test(value) ? [{ type: 'size', step: Number(value), children }] : children, length };
  return { nodes: [{ type: TAG_WRAPS[tag], children }], length };
}

/** The Markdown emphasis at `at`, or null. */
function readMark(text: string, at: number, depth: number): { nodes: TsInline[]; length: number } | null {
  for (const [mark, type] of MARKS) {
    if (!text.startsWith(mark, at)) continue;
    const from = at + mark.length;
    if (!/\S/.test(text[from] ?? '')) continue;
    const word = mark[0] === '_';
    if (word && LETTER.test(text[at - 1] ?? '')) continue;
    for (let end = text.indexOf(mark, from + 1); end > 0; end = text.indexOf(mark, end + 1)) {
      if (mark.length === 2 && text[end + 2] === mark[0]) end++; // ***both***
      const after = text[end + mark.length] ?? '';
      if (/\s/.test(text[end - 1]) || (word && LETTER.test(after))) continue;
      if (mark.length === 1 && (after === mark || text[end - 1] === mark)) continue;
      const inner = text.slice(from, end);
      if ((type === 'sup' || type === 'sub') && /\s/.test(inner)) break;
      return { nodes: [{ type, children: parseTsInline(inner, depth + 1) }], length: end + mark.length - at };
    }
  }
  return null;
}

/** The address at the start of `text`, without the punctuation of the sentence around it. */
function bareAddress(text: string): string {
  let url = BARE.exec(text)?.[0] ?? '';
  const open = url.split('(').length;
  let close = url.split(')').length;
  while (url && ('?!.,:*_~'.includes(url.slice(-1)) || (url.endsWith(')') && close > open))) {
    if (url.endsWith(')')) close--;
    url = url.slice(0, -1);
  }
  return url;
}

function readOther(text: string, at: number, depth: number): { nodes: TsInline[]; length: number } | null {
  const rest = text.slice(at);
  const escaped = /^\\([!-/:-@[-`{-~])/.exec(rest);
  if (escaped) return { nodes: [{ type: 'text', text: escaped[1] }], length: 2 };
  const code = /^(`+)([^`]+)\1(?!`)/.exec(rest);
  if (code) return { nodes: [{ type: 'code', text: code[2] }], length: code[0].length };
  // Pictures only come as [img]
  const picture = /^!\[[^\]\n]*\]\([^)\n]*\)/.exec(rest)?.[0];
  if (picture) return { nodes: [{ type: 'text', text: picture }], length: picture.length };
  const link = /^\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/.exec(rest);
  if (link) return { nodes: [linkTo(link[2], parseTsInline(link[1], depth + 1))], length: link[0].length };
  const bare = LETTER.test(text[at - 1] ?? '') ? '' : bareAddress(rest);
  if (bare) return { nodes: [linkTo(bare, [{ type: 'text', text: bare }])], length: bare.length };
  return null;
}

export function parseTsInline(text: string, depth = 0): TsInline[] {
  if (depth > MAX_DEPTH) return [{ type: 'text', text }];
  const out: TsInline[] = [];
  const add = (node: TsInline) => {
    const prev = out[out.length - 1];
    if (node.type === 'text' && prev?.type === 'text') prev.text += node.text;
    else out.push(node);
  };
  for (let at = 0; at < text.length;) {
    // Everything special starts with one of these characters.
    const found = !/[\\`[!hHwW*_~=+|^]/.test(text[at]) ? null
      : (text[at] === '[' && readTag(text.slice(at), depth)) || readOther(text, at, depth) || readMark(text, at, depth);
    if (found) found.nodes.forEach(add);
    else add({ type: 'text', text: text[at] });
    at += found ? found.length : 1;
  }
  return out;
}

const ALIGN_LINE = /^\[(left|center|right)\]$/i;
const ITEM = /^(?:[-*+]|(\d{1,9})[.)])\s+(\S.*)$/;
const TASK = /^\[([ x])\]\s+(\S.*)$/i;

export function parseTsText(source: string, depth = 0): TsBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: TsBlock[] = [];
  let next = 0;
  while (next < lines.length) {
    const line = lines[next++].trim();
    // The client shows an empty line as one.
    if (!line) {
      blocks.push({ type: 'line', content: [] });
      continue;
    }

    const align = ALIGN_LINE.exec(line)?.[1].toLowerCase() as 'left' | 'center' | 'right' | undefined;
    const close = align ? lines.findIndex((l, j) => j >= next && l.trim().toLowerCase() === `[/${align}]`) : -1;
    if (align && close > 0 && depth < MAX_DEPTH) {
      blocks.push({ type: 'align', align, blocks: parseTsText(lines.slice(next, close).join('\n'), depth + 1) });
      next = close + 1;
      continue;
    }
    if (/^```[^`]*$/.test(line)) {
      const end = lines.findIndex((l, j) => j >= next && /^`{3,}$/.test(l.trim()));
      const stop = end < 0 ? lines.length : end;
      blocks.push({ type: 'code', text: lines.slice(next, stop).join('\n') });
      next = stop + 1;
      continue;
    }
    if (line.startsWith('>') && depth < MAX_DEPTH) {
      const from = next - 1;
      while (lines[next]?.trim().startsWith('>')) next++;
      blocks.push({ type: 'quote', blocks: parseTsText(lines.slice(from, next).map((l) => l.trim().slice(1)).join('\n'), depth + 1) });
      continue;
    }
    const item = ITEM.exec(line);
    if (item && !/^(?:[-*]\s*){3,}$/.test(line)) {
      const ordered = item[1] !== undefined;
      let list = blocks[blocks.length - 1];
      if (list?.type !== 'list' || list.ordered !== ordered) blocks.push(list = { type: 'list', ordered, start: Number(item[1] ?? 1), items: [] });
      const task = TASK.exec(item[2]);
      list.items.push(task ? { done: task[1] !== ' ', content: parseTsInline(task[2]) } : { content: parseTsInline(item[2]) });
      continue;
    }
    const heading = /^(#{1,6})\s+(\S.*)$/.exec(line);
    if (heading) blocks.push({ type: 'heading', level: heading[1].length, content: parseTsInline(heading[2]) });
    else if (/^(?:\[hr\]|(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/i.test(line)) blocks.push({ type: 'rule' });
    else blocks.push({ type: 'line', content: parseTsInline(line) });
  }
  return blocks;
}
