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
const OPEN_TAG = /^\[(b|i|u|s|left|center|right|url|img|color|size)(?:=([^\]\n]*)|\s+([^\]\n]*))?\]/i;

/** Deeper nesting stays text, so a hostile text cannot exhaust the stack. */
const MAX_DEPTH = 12;

/** Where the tag opened before `from` closes, or -1; the same tag inside it counts. */
function closingTag(text: string, tag: string, from: number): number {
  const either = new RegExp(`\\[(/?)${tag}(?:[=\\s][^\\]]*)?\\]`, 'gi');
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

function linkTo(address: string, children: TsInline[]): TsInline {
  // Without a scheme the client opens it over https.
  const href = /^[\w-]+(?:\.[\w-]+)+(?:[/?#]|$)/.test(address) ? `https://${address}` : address;
  return { type: 'link', href: SAFE_HREF.test(href) ? href : null, children };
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
  if (tag === 'url') return { nodes: [linkTo(value || inner.trim(), value ? parseTsInline(inner, depth + 1) : [{ type: 'text', text: inner }])], length };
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
    if (word && /\w/.test(text[at - 1] ?? '')) continue;
    for (let end = text.indexOf(mark, from + 1); end > 0; end = text.indexOf(mark, end + 1)) {
      if (mark.length === 2 && text[end + 2] === mark[0]) end++; // ***both***
      const after = text[end + mark.length] ?? '';
      if (/\s/.test(text[end - 1]) || (word && /\w/.test(after))) continue;
      if (mark.length === 1 && (after === mark || text[end - 1] === mark)) continue;
      const inner = text.slice(from, end);
      if ((type === 'sup' || type === 'sub') && /\s/.test(inner)) break;
      return { nodes: [{ type, children: parseTsInline(inner, depth + 1) }], length: end + mark.length - at };
    }
  }
  return null;
}

function readOther(text: string, at: number, depth: number): { nodes: TsInline[]; length: number } | null {
  const rest = text.slice(at);
  const escaped = /^\\([!-/:-@[-`{-~])/.exec(rest);
  if (escaped) return { nodes: [{ type: 'text', text: escaped[1] }], length: 2 };
  const code = /^(`+)([^`]+)\1(?!`)/.exec(rest);
  if (code) return { nodes: [{ type: 'code', text: code[2] }], length: code[0].length };
  const link = /^\[([^\]\n]+)\]\(([^)\s]+)\)/.exec(rest);
  if (link) return { nodes: [linkTo(link[2], parseTsInline(link[1], depth + 1))], length: link[0].length };
  const bare = /\w/.test(text[at - 1] ?? '') ? null : /^(?:https?:\/\/|www\.)[^\s<>"[\]]*[^\s<>"[\].,;:!?)]/i.exec(rest);
  if (bare) return { nodes: [linkTo(bare[0], [{ type: 'text', text: bare[0] }])], length: bare[0].length };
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
    const found = !/[\\`[hHwW*_~=+|^]/.test(text[at]) || (text[at] === '!' && text[at + 1] === '[') ? null
      : (text[at] === '[' && readTag(text.slice(at), depth)) || readOther(text, at, depth) || readMark(text, at, depth);
    if (found) found.nodes.forEach(add);
    else add({ type: 'text', text: text[at] });
    at += found ? found.length : 1;
  }
  return out;
}

const ALIGN_LINE = /^\[(left|center|right)\]$/i;
const ITEM = /^(?:[-*+]|(\d{1,9})[.)])\s+(?:\[([ x])\]\s+)?(.+)$/i;

export function parseTsText(source: string, depth = 0): TsBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: TsBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    // The client shows an empty line as one.
    if (!line) {
      blocks.push({ type: 'line', content: [] });
      continue;
    }

    const align = ALIGN_LINE.exec(line)?.[1].toLowerCase() as 'left' | 'center' | 'right' | undefined;
    const close = align ? lines.findIndex((l, j) => j > i && l.trim().toLowerCase() === `[/${align}]`) : -1;
    if (align && close > 0 && depth < MAX_DEPTH) {
      blocks.push({ type: 'align', align, blocks: parseTsText(lines.slice(i + 1, close).join('\n'), depth + 1) });
      i = close;
      continue;
    }
    if (line.startsWith('```')) {
      const end = lines.findIndex((l, j) => j > i && l.trim().startsWith('```'));
      const stop = end < 0 ? lines.length : end;
      blocks.push({ type: 'code', text: lines.slice(i + 1, stop).join('\n') });
      i = stop;
      continue;
    }
    if (line.startsWith('>') && depth < MAX_DEPTH) {
      let end = i;
      while (lines[end + 1]?.trim().startsWith('>')) end++;
      blocks.push({ type: 'quote', blocks: parseTsText(lines.slice(i, end + 1).map((l) => l.trim().slice(1)).join('\n'), depth + 1) });
      i = end;
      continue;
    }
    const item = ITEM.exec(line);
    if (item && !/^(?:[-*]\s*){3,}$/.test(line)) {
      const ordered = item[1] !== undefined;
      let list = blocks[blocks.length - 1];
      if (list?.type !== 'list' || list.ordered !== ordered) blocks.push(list = { type: 'list', ordered, start: Number(item[1] ?? 1), items: [] });
      list.items.push({ ...(item[2] && { done: item[2] !== ' ' }), content: parseTsInline(item[3]) });
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) blocks.push({ type: 'heading', level: heading[1].length, content: parseTsInline(heading[2]) });
    else if (/^(?:\[hr\]|(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/i.test(line)) blocks.push({ type: 'rule' });
    else blocks.push({ type: 'line', content: parseTsInline(line) });
  }
  return blocks;
}
