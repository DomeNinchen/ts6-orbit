import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Image as ImageIcon } from 'lucide-react';
import { parseTsText, type TsBlock, type TsInline, type TsTextWrap } from '@ts6/common';
import { filesApi } from '@/api/files.api';
import { limitImageFetch } from '@/lib/concurrency-limiter';
import { useServerStore } from '@/stores/server.store';
import { useAuthStore } from '@/stores/auth.store';
import { cn } from '@/lib/utils';

// The names the TeamSpeak client uses for its size steps.
const SIZES: Record<string, string> = { 4: 'xxx-large', 3: 'xx-large', 2: 'x-large', 1: 'large', [-1]: 'small', [-2]: 'x-small', [-3]: 'xx-small' };
const HEADINGS = ['2em', '1.5em', '1.25em', '1.1em', '1em', '0.9em'];
const WRAPS: Record<TsTextWrap, (children: ReactNode) => ReactNode> = {
  bold: (c) => <strong>{c}</strong>,
  italic: (c) => <em>{c}</em>,
  underline: (c) => <u>{c}</u>,
  strike: (c) => <s>{c}</s>,
  mark: (c) => <mark>{c}</mark>,
  insert: (c) => <ins>{c}</ins>,
  spoiler: (c) => <span className="rounded bg-foreground text-transparent hover:text-background">{c}</span>,
  sup: (c) => <sup>{c}</sup>,
  sub: (c) => <sub>{c}</sub>,
  left: (c) => <span className="block text-left">{c}</span>,
  center: (c) => <span className="block text-center">{c}</span>,
  right: (c) => <span className="block text-right">{c}</span>,
};

/** A picture from a channel's files, read with the app's own login. */
function ChannelImage({ image }: { image: Extract<TsInline, { type: 'image' }> }) {
  const { t } = useTranslation();
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const mayRead = useAuthStore((st) => st.can('files.manage'));
  const { data: blob, error } = useQuery({
    queryKey: ['file-preview', c, s, image.cid, image.path],
    queryFn: ({ signal }) => limitImageFetch(() => filesApi.preview(c!, s!, image.cid, image.path, signal)),
    enabled: mayRead && !!c && !!s,
    // The server shows a few pictures at a time to everybody together, so a refused one may work a moment later
    retry: 2,
    retryDelay: 800,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) return setUrl(null);
    const objectUrl = URL.createObjectURL(blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [blob]);

  const name = image.path.slice(image.path.lastIndexOf('/') + 1);
  if (url) return <img src={url} alt={name} width={image.width} height={image.height} className={cn('inline-block max-w-full', !image.height && 'max-h-[300px]')} />;
  return (
    <span className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">
      <ImageIcon className="h-3.5 w-3.5 shrink-0" />
      {error ? t('components.teamSpeakText.imageFailed', { name }) : name}
    </span>
  );
}

function Inline({ nodes }: { nodes: TsInline[] }) {
  return (
    <>
      {nodes.map((node, i) => {
        if (node.type === 'text') return <span key={i}>{node.text}</span>;
        if (node.type === 'code') return <code key={i} className="rounded bg-muted px-1 font-mono text-[0.9em]">{node.text}</code>;
        if (node.type === 'image') return <ChannelImage key={i} image={node} />;
        const children = <Inline nodes={node.children} />;
        if (node.type === 'color') return <span key={i} style={{ color: node.color }}>{children}</span>;
        if (node.type === 'size') return <span key={i} style={{ fontSize: SIZES[node.step] }}>{children}</span>;
        if (node.type === 'link') {
          return node.href
            ? <a key={i} href={node.href} target="_blank" rel="noopener noreferrer" className="text-primary-text underline">{children}</a>
            : <span key={i} className="underline decoration-dotted">{children}</span>;
        }
        return <span key={i} className="contents">{WRAPS[node.type](children)}</span>;
      })}
    </>
  );
}

function Blocks({ blocks }: { blocks: TsBlock[] }) {
  return (
    <>
      {blocks.map((block, i) => {
        switch (block.type) {
          case 'line': return <p key={i}>{block.content.length ? <Inline nodes={block.content} /> : <br />}</p>;
          // Not a real heading: it belongs to TeamSpeak's text, not to this page's outline.
          case 'heading': return <p key={i} className="font-bold" style={{ fontSize: HEADINGS[block.level - 1], lineHeight: 1.25 }}><Inline nodes={block.content} /></p>;
          case 'rule': return <hr key={i} className="border-border" />;
          case 'code': return <pre key={i} className="overflow-x-auto rounded bg-muted p-2 font-mono text-xs">{block.text}</pre>;
          case 'quote': return <blockquote key={i} className="space-y-1 border-l-2 border-border pl-3 text-muted-foreground"><Blocks blocks={block.blocks} /></blockquote>;
          case 'align': return <div key={i} className="space-y-1" style={{ textAlign: block.align }}><Blocks blocks={block.blocks} /></div>;
          case 'list': {
            const Tag = block.ordered ? 'ol' : 'ul';
            return (
              <Tag key={i} start={block.ordered ? block.start : undefined} className={cn('pl-5', block.ordered ? 'list-decimal' : 'list-disc')}>
                {block.items.map((item, j) => (
                  <li key={j} className={cn(item.done !== undefined && 'list-none')}>
                    {item.done !== undefined && <span className="mr-1.5">{item.done ? '☑' : '☐'}</span>}
                    <Inline nodes={item.content} />
                  </li>
                ))}
              </Tag>
            );
          }
        }
      })}
    </>
  );
}

/** A TeamSpeak text as the client shows it. */
export function TeamSpeakText({ text }: { text: string }) {
  const blocks = useMemo(() => parseTsText(text), [text]);
  return <div className="space-y-1 text-sm wrap-anywhere"><Blocks blocks={blocks} /></div>;
}
