import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WidgetChannelNode, WidgetData } from '@ts6/common';
import { renderWidgetSvg } from './widget-svg.js';

const channel = (cid: number, name: string, extra: Partial<WidgetChannelNode> = {}): WidgetChannelNode => ({
  cid, name, hasPassword: false, isspacer: false, spacerType: 'none', spacerText: '', clients: [], children: [], ...extra,
});

const data = (channelTree: WidgetChannelNode[]): WidgetData => ({
  serverName: 'Test', serverHost: 'ts.example', serverPort: 9987, onlineUsers: 2, maxClients: 32, uptime: 60,
  platform: 'Linux', version: '6', theme: 'dark', showChannelTree: true, showClients: true, channelTree,
  fetchedAt: '', displayMode: 'simple',
});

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
