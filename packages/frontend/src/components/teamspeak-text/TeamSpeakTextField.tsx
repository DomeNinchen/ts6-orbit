import { useId, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { AlignCenter, Bold, Image as ImageIcon, Italic, Link, List, Palette, Type, Underline } from 'lucide-react';
import { utf8Length } from '@ts6/common';
import { useAuthStore } from '@/stores/auth.store';
import { linkSelection, prefixLines, wrapSelection, type TextEdit } from '@/lib/text-format';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Textarea } from '@/components/ui/textarea';
import { ChannelImageDialog } from './ChannelImageDialog';
import { TeamSpeakText } from './TeamSpeakText';

const COLORS = { red: '#e53935', orange: '#fb8c00', yellow: '#fdd835', green: '#43a047', cyan: '#00acc1', blue: '#1e88e5', purple: '#8e24aa', gray: '#9e9e9e' };
const SIZES = ['+3', '+2', '+1', '-1', '-2'];
const ALIGNMENTS = ['left', 'center', 'right'];

/** A text TeamSpeak shows with formatting: buttons for its BBCode, its limit in bytes and a live preview. */
export function TeamSpeakTextField({ label, value: stored, onChange, maxBytes, rows, placeholder, disabled, cid }: {
  label: string; value: string; onChange: (v: string) => void; maxBytes: number;
  rows?: number; placeholder?: string; disabled?: boolean;
  /** The channel whose pictures the image button offers first. */
  cid?: number;
}) {
  const { t } = useTranslation();
  const tx = (key: string) => t(`components.teamSpeakText.${key}`);
  const ref = useRef<HTMLTextAreaElement>(null);
  const countId = useId();
  const applied = useRef(false);
  const [pickImage, setPickImage] = useState(false);
  const mayReadFiles = useAuthStore((s) => s.can('files.manage'));
  // A text area counts every line break as one character, so the text has to as well.
  const value = stored.replace(/\r\n?/g, '\n');
  const bytes = utf8Length(stored);
  const tooLong = bytes > maxBytes;

  const apply = (change: (start: number, end: number) => TextEdit) => {
    const el = ref.current!;
    const edit = change(el.selectionStart, el.selectionEnd);
    // The new text has to be in the field before a part of it can be selected.
    flushSync(() => onChange(edit.text));
    el.focus();
    el.setSelectionRange(edit.start, edit.end);
    applied.current = true;
  };
  const wrap = (before: string, after: string) => apply((start, end) => wrapSelection(value, start, end, before, after, tx('sample')));
  const link = () => apply((start, end) => linkSelection(value, start, end, tx('sample')));
  const insertImage = (address: string) => {
    setPickImage(false);
    const code = `[img]${address}[/img]`;
    apply((_, end) => ({ text: value.slice(0, end) + code + value.slice(end), start: end + code.length, end: end + code.length }));
  };

  const button = (key: string, Icon: typeof Bold, onClick?: () => void) => (
    <Button type="button" size="icon" variant="ghost" className="h-7 w-7" disabled={disabled} onClick={onClick} aria-label={tx(key)} title={tx(key)}>
      <Icon className="h-3.5 w-3.5" />
    </Button>
  );
  const menu = (key: string, Icon: typeof Bold, items: ReactNode) => (
    <DropdownMenu onOpenChange={(open) => { if (open) applied.current = false; }}>
      <DropdownMenuTrigger asChild>{button(key, Icon)}</DropdownMenuTrigger>
      {/* After a choice the focus goes back to the text; closed without one, to the button. */}
      <DropdownMenuContent align="start" onCloseAutoFocus={(e) => { if (applied.current) { e.preventDefault(); ref.current?.focus(); } }}>{items}</DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div className="space-y-1">
      <div role="toolbar" aria-label={t('components.teamSpeakText.toolbar', { field: label })} className="flex flex-wrap gap-0.5">
        {button('bold', Bold, () => wrap('[b]', '[/b]'))}
        {button('italic', Italic, () => wrap('[i]', '[/i]'))}
        {button('underline', Underline, () => wrap('[u]', '[/u]'))}
        {menu('color', Palette, Object.entries(COLORS).map(([name, hex]) => (
          <DropdownMenuItem key={name} onSelect={() => wrap(`[color=${hex}]`, '[/color]')}>
            <span className="mr-2 h-3.5 w-3.5 rounded-full border border-border" style={{ backgroundColor: hex }} />{tx(`colors.${name}`)}
          </DropdownMenuItem>
        )))}
        {menu('size', Type, SIZES.map((step) => (
          <DropdownMenuItem key={step} onSelect={() => wrap(`[size=${step}]`, '[/size]')}>{tx(`sizes.${step}`)}</DropdownMenuItem>
        )))}
        {button('link', Link, link)}
        {mayReadFiles && button('image', ImageIcon, () => setPickImage(true))}
        {button('list', List, () => apply((start, end) => prefixLines(value, start, end, '- ')))}
        {menu('align', AlignCenter, ALIGNMENTS.map((side) => (
          <DropdownMenuItem key={side} onSelect={() => wrap(`[${side}]`, `[/${side}]`)}>{tx(`alignments.${side}`)}</DropdownMenuItem>
        )))}
      </div>
      <Textarea ref={ref} aria-label={label} aria-describedby={countId} aria-invalid={tooLong} value={value} onChange={(e) => onChange(e.target.value)}
        rows={rows} placeholder={placeholder} disabled={disabled} />
      <p id={countId} className={tooLong ? 'text-[11px] text-destructive' : 'text-right text-[11px] text-muted-foreground'}>
        {tooLong ? t('common.tooLongBytes', { bytes, max: maxBytes }) : t('components.teamSpeakText.bytes', { bytes, max: maxBytes })}
      </p>
      {value.trim() && !disabled && (
        <div>
          <p className="text-[11px] text-muted-foreground">{tx('preview')}</p>
          {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- an area that scrolls has to take the focus, or the keyboard cannot scroll it */}
          <div role="region" aria-label={`${tx('preview')}: ${label}`} tabIndex={0} className="mt-1 max-h-64 overflow-y-auto rounded-md border border-border bg-muted/30 p-3">
            <TeamSpeakText text={value.slice(0, maxBytes)} />
          </div>
        </div>
      )}
      {pickImage && <ChannelImageDialog initialCid={cid} onSelect={insertImage} onClose={() => setPickImage(false)}
        onCloseAutoFocus={(e) => { e.preventDefault(); ref.current?.focus(); }} />}
    </div>
  );
}
