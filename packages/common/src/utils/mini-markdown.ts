/**
 * The small Markdown subset of the public page's rules and FAQ answers (#555): headings (# ## ###),
 * **bold**, *italic*, "-" / "1." lists, [links](https://...) and paragraphs. It only produces this
 * tree, never HTML; the page renders it as React elements, so markup in the text stays text.
 * Not supported on purpose (stays plain text): nested lists, bold inside italic, images, raw HTML.
 */
export type MdInline =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'italic'; text: string }
  | { type: 'link'; text: string; href: string };

export type MdBlock =
  | { type: 'heading'; level: 1 | 2 | 3; content: MdInline[] }
  | { type: 'paragraph'; lines: MdInline[][] }
  | { type: 'list'; ordered: boolean; items: MdInline[][] };

// A marker needs text right inside it, so "5 * 3 * 2" stays as it is. The text of a link has at most 1000 characters.
const INLINE = /\*\*(?!\s)(.+?)(?<!\s)\*\*|\*(?!\s)(.+?)(?<!\s)\*|\[([^\]\n]{1,1000})\]\(([^)\s]+)\)/g;
// Only web links; javascript:, data: and everything else stays text.
const SAFE_HREF = /^https?:\/\/[^\s<>"'`]+$/i;

export function parseMdInline(text: string): MdInline[] {
  const out: MdInline[] = [];
  const addText = (s: string) => {
    const prev = out[out.length - 1];
    if (prev?.type === 'text') prev.text += s;
    else if (s) out.push({ type: 'text', text: s });
  };
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    addText(text.slice(last, m.index));
    if (m[1] !== undefined) out.push({ type: 'bold', text: m[1] });
    else if (m[2] !== undefined) out.push({ type: 'italic', text: m[2] });
    else if (SAFE_HREF.test(m[4])) out.push({ type: 'link', text: m[3], href: m[4] });
    else addText(m[0]);
    last = m.index + m[0].length;
  }
  addText(text.slice(last));
  return out;
}

export function parseMiniMarkdown(source: string): MdBlock[] {
  const blocks: MdBlock[] = [];
  let paragraph: Extract<MdBlock, { type: 'paragraph' }> | null = null;
  let list: Extract<MdBlock, { type: 'list' }> | null = null;

  for (const raw of source.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) { paragraph = list = null; continue; }

    const heading = /^(#{1,3})\s+(\S.*)$/.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length as 1 | 2 | 3, content: parseMdInline(heading[2]) });
      paragraph = list = null;
      continue;
    }

    const bullet = /^[-*]\s+(\S.*)$/.exec(line);
    const numbered = /^\d{1,9}[.)]\s+(\S.*)$/.exec(line);
    const item = bullet ?? numbered;
    if (item) {
      const ordered = !bullet;
      if (!list || list.ordered !== ordered) blocks.push(list = { type: 'list', ordered, items: [] });
      list.items.push(parseMdInline(item[1]));
      paragraph = null;
      continue;
    }

    if (!paragraph) blocks.push(paragraph = { type: 'paragraph', lines: [] });
    paragraph.lines.push(parseMdInline(line));
    list = null;
  }
  return blocks;
}
