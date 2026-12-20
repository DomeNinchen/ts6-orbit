import type { WidgetChannelNode } from '../types/api.js';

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
