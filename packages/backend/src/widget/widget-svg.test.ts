import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Resvg } from '@resvg/resvg-js';
import { WIDGET_THEMES } from '@ts6/common';
import type { WidgetChannelNode, WidgetData, WidgetTheme } from '@ts6/common';
import { renderWidgetSvg } from './widget-svg.js';

const channel = (cid: number, name: string, extra: Partial<WidgetChannelNode> = {}): WidgetChannelNode => ({
  cid, name, hasPassword: false, isspacer: false, spacerType: 'none', spacerText: '', clients: [], children: [], ...extra,
});

const data = (channelTree: WidgetChannelNode[]): WidgetData => ({
  serverName: 'Test', serverHost: 'ts.example', serverPort: 9987, onlineUsers: 2, maxClients: 32, uptime: 60,
  platform: 'Linux', version: '6', theme: 'dark', showChannelTree: true, showClients: true, channelTree,
  fetchedAt: '', displayMode: 'simple',
});

/** A red picture of 2x2 pixels. */
const RED = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGP4z8DwnwGMgRQAH+4D/dJQfRoAAAAASUVORK5CYII=';
const svgHeight = (svg: string) => Number(svg.match(/<svg[^>]* height="(\d+)"/)![1]);

describe('renderWidgetSvg spacers (#600)', () => {
  const spacer = channel(1, '[cspacer1]TALK ZONE', {
    isspacer: true, spacerType: 'center', spacerText: 'TALK ZONE',
    clients: [{ clid: 5, nickname: 'InSpacer', isAway: false, isMuted: false }],
    children: [channel(2, 'Chill', { clients: [{ clid: 6, nickname: 'Below', isAway: false, isMuted: false }] })],
  });

  it('draws the sub-channels and clients of a spacer', () => {
    const svg = renderWidgetSvg(data([spacer]));
    assert.match(svg, />TALK ZONE</);
    assert.match(svg, />Chill</);
    assert.match(svg, />InSpacer</);
    assert.match(svg, />Below</);
  });

  it('has the same height as a plain channel with the same rows', () => {
    const plain = { ...spacer, isspacer: false, spacerType: 'none' as const, spacerText: '' };
    assert.equal(svgHeight(renderWidgetSvg(data([spacer]))), svgHeight(renderWidgetSvg(data([plain]))));
  });
});

describe('renderWidgetSvg channel icons (#671)', () => {
  const icons = new Map([[777, 'data:image/png;base64,AAAA']]);
  const tree = [channel(1, 'One', { iconId: 777 }), channel(2, 'Two', { iconId: 777 }), channel(3, 'Not there yet', { iconId: 888 }), channel(4, 'None')];

  it('draws an icon in place of the #, its picture only once; without a picture the # stays', () => {
    const svg = renderWidgetSvg(data(tree), icons);
    assert.equal(svg.match(/data:image\/png/g)!.length, 1);
    assert.equal(svg.match(/<use href="#icon-777"/g)!.length, 2);
    assert.equal(svg.match(/>#</g)!.length, 2);
    assert.ok(!svg.includes('icon-888'));
  });

  it('is really drawn in the PNG', () => {
    const draw = (uri: string) => new Resvg(renderWidgetSvg(data([channel(1, 'One', { iconId: 777 })]), new Map([[777, uri]]))).render();
    const { pixels, width } = draw(RED);
    // the middle of the 16 px icon of the first row
    const [x, y] = [14 + 8, 86 + 10];
    assert.deepEqual([...pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)], [255, 0, 0, 255]);
  });
});

/** Colour as [r, g, b], drawn over `under` where it is see-through. */
const rgb = (color: string, under = [0, 0, 0]): number[] => {
  const [r, g, b, a = 1] = color.startsWith('#')
    ? [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16))
    : color.match(/[\d.]+/g)!.map(Number);
  return [r, g, b].map((v, i) => v * a + under[i] * (1 - a));
};
const luminance = (color: number[]) => color
  .map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
  .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a: number[], b: number[]) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe('widget text contrast', () => {
  for (const theme of Object.keys(WIDGET_THEMES) as WidgetTheme[]) {
    // Around the image lies the website it is embedded in; Transparent lets it through.
    for (const [site, around] of [['dark', [0, 0, 0]], ['white', [255, 255, 255]]] as const) it(`reaches 4.5:1 in ${theme} on a ${site} website`, () => {
      const p = WIDGET_THEMES[theme];
      const page = rgb(p.background, [...around]);
      const header = rgb(p.headerBg, page);
      const card = rgb(p.backgroundSecondary, page);
      const badge = rgb(p.clientColor);
      const badgeText = renderWidgetSvg({ ...data([]), theme }).match(/fill="([^"]+)"[^>]*>ONLINE</)![1];
      const pairs: Record<string, [number[], number[]]> = {
        secondary: [rgb(p.textSecondary, page), page],
        secondaryInHeader: [rgb(p.textSecondary, header), header],
        client: [badge, page],
        accentInHeader: [rgb(p.accent), header],
        accent: [rgb(p.accent), page],
        accentInCard: [rgb(p.accent), card],
        clientInCard: [badge, card],
        secondaryInCard: [rgb(p.textSecondary, card), card],
        badge: [rgb(badgeText, badge), badge],
      };
      for (const [name, [text, background]] of Object.entries(pairs)) {
        assert.ok(contrast(text, background) >= 4.5, `${name}: ${contrast(text, background).toFixed(2)}`);
      }
    });
  }
});
