export interface TextEdit { text: string; start: number; end: number }

// List, heading and quote marks stay in front of a tag, or TeamSpeak no longer reads them as such.
const LINE_START = /^\s*(?:(?:[-*+]|\d{1,9}[.)]|#{1,6})\s+|>\s?)?/;

/**
 * Puts `before` and `after` around the selection, line by line: TeamSpeak shows a tag only when it
 * closes on the line it opened on. Without a selection the sample text goes in, selected.
 */
export function wrapSelection(value: string, start: number, end: number, before: string, after: string, sample: string): TextEdit {
  if (start === end) {
    const text = value.slice(0, start) + before + sample + after + value.slice(end);
    return { text, start: start + before.length, end: start + before.length + sample.length };
  }
  const wrapped = value.slice(start, end).split('\n').map((line, i) => {
    const atLineStart = i > 0 || start === 0 || value[start - 1] === '\n';
    const lead = (atLineStart && LINE_START.exec(line)?.[0]) || '';
    const rest = line.slice(lead.length);
    return rest.trim() ? `${lead}${before}${rest}${after}` : line;
  }).join('\n');
  return { text: value.slice(0, start) + wrapped + value.slice(end), start, end: start + wrapped.length };
}

/** Links the selection; the address is what is still missing, so (the first) one ends up selected. */
export function linkSelection(value: string, start: number, end: number, sample: string): TextEdit {
  const edit = wrapSelection(value, start, end, '[url=https://]', '[/url]', sample);
  const at = edit.text.indexOf('[url=https://]', start);
  return edit.text === value ? edit : { text: edit.text, start: at + 5, end: at + 13 };
}

/** Puts `prefix` in front of every selected line. */
export function prefixLines(value: string, start: number, end: number, prefix: string): TextEdit {
  const from = start === 0 ? 0 : value.lastIndexOf('\n', start - 1) + 1;
  const block = value.slice(from, end).split('\n').map((line) => prefix + line).join('\n');
  return { text: value.slice(0, from) + block + value.slice(end), start: start === end ? from + block.length : from, end: from + block.length };
}
