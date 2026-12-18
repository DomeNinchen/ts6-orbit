import type { CSSProperties } from 'react';
import { parseMiniMarkdown, type MdInline } from '@ts6/common';

/**
 * Renders the rules/FAQ text of a public page (#555) as React elements - the parser only knows a
 * few formats and never yields HTML, so whatever else is in the text shows as text. Inline
 * styles, because the page uses the widget palette and Tailwind's reset removes list markers.
 */
const HEADING_SIZE = { 1: 18, 2: 16, 3: 14 } as const;

function Inline({ parts, linkColor }: { parts: MdInline[]; linkColor?: string }) {
  return (
    <>
      {parts.map((part, i) => {
        if (part.type === 'bold') return <strong key={i}>{part.text}</strong>;
        if (part.type === 'italic') return <em key={i}>{part.text}</em>;
        if (part.type === 'link') {
          return (
            <a key={i} href={part.href} target="_blank" rel="noopener noreferrer nofollow" style={{ color: linkColor, textDecoration: 'underline' }}>
              {part.text}
            </a>
          );
        }
        return <span key={i}>{part.text}</span>;
      })}
    </>
  );
}

export function MiniMarkdown({ text, linkColor, style }: { text: string; linkColor?: string; style?: CSSProperties }) {
  return (
    <div style={{ overflowWrap: 'anywhere', lineHeight: 1.55, ...style }}>
      {parseMiniMarkdown(text).map((block, i) => {
        const margin = { margin: i === 0 ? '0 0 8px' : '12px 0 8px' };
        if (block.type === 'heading') {
          const Tag = (['h2', 'h3', 'h4'] as const)[block.level - 1];
          return <Tag key={i} style={{ ...margin, fontSize: HEADING_SIZE[block.level], fontWeight: 700 }}><Inline parts={block.content} linkColor={linkColor} /></Tag>;
        }
        if (block.type === 'list') {
          const Tag = block.ordered ? 'ol' : 'ul';
          return (
            <Tag key={i} style={{ ...margin, paddingLeft: '1.4em', listStyle: block.ordered ? 'decimal' : 'disc' }}>
              {block.items.map((item, j) => <li key={j}><Inline parts={item} linkColor={linkColor} /></li>)}
            </Tag>
          );
        }
        return (
          <p key={i} style={margin}>
            {block.lines.map((line, j) => <span key={j}>{j > 0 && <br />}<Inline parts={line} linkColor={linkColor} /></span>)}
          </p>
        );
      })}
    </div>
  );
}
