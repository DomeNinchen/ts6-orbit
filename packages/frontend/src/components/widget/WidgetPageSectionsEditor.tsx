import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { ArrowDown, ArrowUp, Bold, GripVertical, Heading, Italic, Link, List, ListOrdered, Plus, Trash2 } from 'lucide-react';
import {
  WIDGET_ABOUT_MAX_LENGTH, WIDGET_FAQ_ANSWER_MAX_LENGTH, WIDGET_FAQ_MAX_ENTRIES, WIDGET_FAQ_QUESTION_MAX_LENGTH, WIDGET_RULES_MAX_LENGTH,
} from '@ts6/common';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { MiniMarkdown } from './MiniMarkdown';

/** A FAQ entry while it is edited; `key` only identifies it for dragging and is never saved. */
export interface FaqDraft { key: number; question: string; answer: string }
let nextKey = 1;
export const faqDraft = (question = '', answer = ''): FaqDraft => ({ key: nextKey++, question, answer });

type Format = 'heading' | 'bold' | 'italic' | 'list' | 'ordered' | 'link';
const FORMATS: { id: Format; icon: typeof Bold }[] = [
  { id: 'heading', icon: Heading }, { id: 'bold', icon: Bold }, { id: 'italic', icon: Italic },
  { id: 'list', icon: List }, { id: 'ordered', icon: ListOrdered }, { id: 'link', icon: Link },
];
const LINE_PREFIX: Partial<Record<Format, string>> = { heading: '## ', list: '- ', ordered: '1. ' };

/** A text field for the page's mini Markdown: buttons that insert the marks, and a preview. */
function MarkdownField({ id, value, onChange, maxLength, rows, label }: {
  id: string; value: string; onChange: (v: string) => void; maxLength: number; rows: number; label: string;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLTextAreaElement>(null);
  const [tab, setTab] = useState('write');

  const apply = (format: Format) => {
    const el = ref.current;
    if (!el) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const selected = value.slice(start, end);
    let next: string;
    let selStart: number;
    let selEnd: number;
    const prefix = LINE_PREFIX[format];
    if (prefix) {
      // Every selected line gets the mark at its start.
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      const block = value.slice(lineStart, end).split('\n').map((l) => prefix + l).join('\n');
      next = value.slice(0, lineStart) + block + value.slice(end);
      selStart = lineStart;
      selEnd = lineStart + block.length;
    } else {
      const text = selected || t(`components.widgetManager.sections.format.sample.${format}`);
      const [before, after] = format === 'bold' ? ['**', '**'] : format === 'italic' ? ['*', '*'] : ['[', '](https://)'];
      next = value.slice(0, start) + before + text + after + value.slice(end);
      selStart = start + before.length;
      selEnd = selStart + text.length;
    }
    if (next.length > maxLength) return;
    onChange(next);
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(selStart, selEnd); });
  };

  return (
    <Tabs value={tab} onValueChange={setTab} className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="toolbar" aria-label={t('components.widgetManager.sections.format.label', { field: label })} className="flex flex-wrap gap-0.5">
          {FORMATS.map(({ id: f, icon: Icon }) => (
            <Button key={f} type="button" size="icon" variant="ghost" className="h-7 w-7" onClick={() => apply(f)} disabled={tab !== 'write'}
              aria-label={t(`components.widgetManager.sections.format.${f}`)} title={t(`components.widgetManager.sections.format.${f}`)}>
              <Icon className="h-3.5 w-3.5" />
            </Button>
          ))}
        </div>
        {/* Two short tabs never scroll; visible overflow keeps Lounge's 1 px underline from adding a scrollbar. */}
        <TabsList className="overflow-visible">
          <TabsTrigger value="write" className="px-2 text-xs">{t('components.widgetManager.sections.write')}</TabsTrigger>
          <TabsTrigger value="preview" className="px-2 text-xs">{t('components.widgetManager.sections.preview')}</TabsTrigger>
        </TabsList>
      </div>
      <TabsContent value="write" className="mt-0">
        <Textarea id={id} ref={ref} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} maxLength={maxLength} rows={rows} className="font-mono text-xs" />
        <p className="mt-1 text-right text-[11px] text-muted-foreground">{value.length} / {maxLength}</p>
      </TabsContent>
      <TabsContent value="preview" className="mt-0">
        <div className="min-h-[60px] rounded-md border p-3 text-sm">
          {value.trim() ? <MiniMarkdown text={value} /> : <p className="text-muted-foreground">{t('components.widgetManager.sections.previewEmpty')}</p>}
        </div>
      </TabsContent>
    </Tabs>
  );
}

function FaqItem({ entry, index, count, onChange, onMove, onRemove }: {
  entry: FaqDraft; index: number; count: number;
  onChange: (patch: Partial<FaqDraft>) => void; onMove: (step: -1 | 1) => void; onRemove: () => void;
}) {
  const { t } = useTranslation();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: entry.key });
  const name = entry.question.trim() || t('components.widgetManager.sections.faqEntry', { n: index + 1 });

  return (
    <li
      ref={setNodeRef}
      style={{ transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined, transition }}
      className={cn('space-y-2 rounded-lg border bg-card p-3', isDragging && 'relative z-10 shadow-lg ring-2 ring-primary-text')}
    >
      <div className="flex items-center gap-2 min-w-0">
        <button type="button" ref={setActivatorNodeRef} {...attributes} {...listeners}
          className="cursor-grab touch-none rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={t('components.widgetManager.sections.dragHandle', { name })} title={t('components.widgetManager.sections.dragHandle', { name })}>
          <GripVertical className="h-4 w-4" />
        </button>
        <Label htmlFor={`faq-q-${entry.key}`} className="text-xs text-muted-foreground">{t('components.widgetManager.sections.faqEntry', { n: index + 1 })}</Label>
        <div className="ml-auto flex shrink-0 items-center">
          <Button type="button" size="icon" variant="ghost" className="h-7 w-7" disabled={index === 0} onClick={() => onMove(-1)}
            aria-label={t('components.widgetManager.sections.moveEarlier', { name })} title={t('components.widgetManager.sections.moveEarlier', { name })}>
            <ArrowUp className="h-3.5 w-3.5" />
          </Button>
          <Button type="button" size="icon" variant="ghost" className="h-7 w-7" disabled={index === count - 1} onClick={() => onMove(1)}
            aria-label={t('components.widgetManager.sections.moveLater', { name })} title={t('components.widgetManager.sections.moveLater', { name })}>
            <ArrowDown className="h-3.5 w-3.5" />
          </Button>
          <Button type="button" size="icon" variant="ghost" className="h-7 w-7 text-destructive" onClick={onRemove}
            aria-label={t('components.widgetManager.sections.removeEntry', { name })} title={t('components.widgetManager.sections.removeEntry', { name })}>
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
      <Input id={`faq-q-${entry.key}`} value={entry.question} onChange={(e) => onChange({ question: e.target.value })}
        maxLength={WIDGET_FAQ_QUESTION_MAX_LENGTH} placeholder={t('components.widgetManager.sections.questionPlaceholder')}
        aria-invalid={!entry.question.trim()} />
      <MarkdownField id={`faq-a-${entry.key}`} value={entry.answer} onChange={(answer) => onChange({ answer })}
        maxLength={WIDGET_FAQ_ANSWER_MAX_LENGTH} rows={3}
        label={`${t('components.widgetManager.sections.answer')} (${t('components.widgetManager.sections.faqEntry', { n: index + 1 })})`} />
    </li>
  );
}

/** A section that is one text: its switch and, while it is on, its editor. */
function TextSection({ id, enabledLabel, label, enabled, value, maxLength, onEnabled, onChange }: {
  id: string; enabledLabel: string; label: string; enabled: boolean; value: string; maxLength: number;
  onEnabled: (v: boolean) => void; onChange: (v: string) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <Label htmlFor={`${id}-enabled`}>{enabledLabel}</Label>
        <Switch id={`${id}-enabled`} checked={enabled} onCheckedChange={onEnabled} />
      </div>
      {enabled && <MarkdownField id={id} value={value} onChange={onChange} maxLength={maxLength} rows={8} label={label} />}
    </div>
  );
}

interface Props {
  aboutEnabled: boolean;
  about: string;
  rulesEnabled: boolean;
  rules: string;
  faqEnabled: boolean;
  faq: FaqDraft[];
  onAboutEnabled: (v: boolean) => void;
  onAbout: (v: string) => void;
  onRulesEnabled: (v: boolean) => void;
  onRules: (v: string) => void;
  onFaqEnabled: (v: boolean) => void;
  onFaq: (v: FaqDraft[]) => void;
}

/**
 * About us, rules and FAQ of the public page (#555 stage 2, #583), in page order. Each section has its own switch; a section that
 * is off or empty is left out of the page and its navigation. FAQ order: drag the handle (mouse,
 * touch or keyboard) or use the arrow buttons. Saving is the widget form's.
 */
export function WidgetPageSectionsEditor({
  aboutEnabled, about, rulesEnabled, rules, faqEnabled, faq, onAboutEnabled, onAbout, onRulesEnabled, onRules, onFaqEnabled, onFaq,
}: Props) {
  const { t } = useTranslation();
  const sensors = useSensors(useSensor(PointerSensor), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const move = (from: number, to: number) => onFaq(arrayMove(faq, from, to));
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    move(faq.findIndex((e) => e.key === active.id), faq.findIndex((e) => e.key === over.id));
  };
  const nameOf = (id: string | number) => {
    const i = faq.findIndex((e) => e.key === id);
    return faq[i]?.question.trim() || t('components.widgetManager.sections.faqEntry', { n: i + 1 });
  };

  return (
    <div className="space-y-4">
      <div>
        <p className="text-sm font-medium">{t('components.widgetManager.sections.title')}</p>
        <p className="text-xs text-muted-foreground">{t('components.widgetManager.sections.hint')}</p>
      </div>

      <TextSection id="widget-about" enabledLabel={t('components.widgetManager.sections.aboutEnabled')} label={t('components.widgetManager.sections.about')}
        enabled={aboutEnabled} value={about} maxLength={WIDGET_ABOUT_MAX_LENGTH} onEnabled={onAboutEnabled} onChange={onAbout} />
      <TextSection id="widget-rules" enabledLabel={t('components.widgetManager.sections.rulesEnabled')} label={t('components.widgetManager.sections.rules')}
        enabled={rulesEnabled} value={rules} maxLength={WIDGET_RULES_MAX_LENGTH} onEnabled={onRulesEnabled} onChange={onRules} />

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label htmlFor="widget-faq-enabled">{t('components.widgetManager.sections.faqEnabled')}</Label>
          <Switch id="widget-faq-enabled" checked={faqEnabled} onCheckedChange={onFaqEnabled} />
        </div>
        {faqEnabled && (
          <>
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={onDragEnd}
              accessibility={{
                announcements: {
                  onDragStart: ({ active }) => t('components.widgetManager.sections.dnd.start', { name: nameOf(active.id) }),
                  onDragOver: ({ active, over }) => over && over.id !== active.id
                    ? t('components.widgetManager.sections.dnd.over', { name: nameOf(active.id), target: nameOf(over.id) }) : undefined,
                  onDragEnd: ({ active, over }) => over
                    ? t('components.widgetManager.sections.dnd.end', { name: nameOf(active.id), target: nameOf(over.id) })
                    : t('components.widgetManager.sections.dnd.cancel', { name: nameOf(active.id) }),
                  onDragCancel: ({ active }) => t('components.widgetManager.sections.dnd.cancel', { name: nameOf(active.id) }),
                },
                screenReaderInstructions: { draggable: t('components.widgetManager.sections.dnd.instructions') },
              }}
            >
              <SortableContext items={faq.map((e) => e.key)} strategy={verticalListSortingStrategy}>
                <ol className="space-y-2">
                  {faq.map((entry, index) => (
                    <FaqItem
                      key={entry.key}
                      entry={entry}
                      index={index}
                      count={faq.length}
                      onChange={(patch) => onFaq(faq.map((e) => (e.key === entry.key ? { ...e, ...patch } : e)))}
                      onMove={(step) => move(index, index + step)}
                      onRemove={() => onFaq(faq.filter((e) => e.key !== entry.key))}
                    />
                  ))}
                </ol>
              </SortableContext>
            </DndContext>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" variant="outline" disabled={faq.length >= WIDGET_FAQ_MAX_ENTRIES} onClick={() => onFaq([...faq, faqDraft()])}>
                <Plus className="h-3.5 w-3.5 mr-1.5" /> {t('components.widgetManager.sections.addEntry')}
              </Button>
              <span className="text-[11px] text-muted-foreground">{faq.length} / {WIDGET_FAQ_MAX_ENTRIES}</span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
