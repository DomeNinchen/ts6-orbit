import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ACCENT_PRESETS, DARK_BASE_THEMES, DESIGNS, LIGHT_BASE_THEMES, NAV_SECTIONS, parseUserSetting } from '@ts6/common';

test('channelTreeIdleMinutes takes whole minutes from 1 to 1440 only', () => {
  assert.equal(parseUserSetting('channelTreeIdleMinutes', 5), 5);
  assert.equal(parseUserSetting('channelTreeIdleMinutes', 1), 1);
  assert.equal(parseUserSetting('channelTreeIdleMinutes', 1440), 1440);
  for (const bad of [0, -1, 1441, 2.5, '5', null, undefined, {}]) {
    assert.equal(parseUserSetting('channelTreeIdleMinutes', bad), null, String(bad));
  }
});

test('the area heights take auto, fill or whole pixels from 200 to 2000 only', () => {
  for (const key of [
    'channelTreeHeight', 'onlineGroupsHeight', 'botFlowsHeight', 'musicBotsHeight', 'supportQueueHeight',
    'filesHeight', 'iconsHeight', 'permissionsHeight', 'serverGroupsHeight',
  ] as const) {
    for (const ok of ['auto', 'fill', 200, 450, 2000]) assert.equal(parseUserSetting(key, ok), ok);
    for (const bad of [199, 2001, -300, 300.5, NaN, '600', 'Auto', '', null, undefined, {}, [300]]) {
      assert.equal(parseUserSetting(key, bad), null, `${key}: ${String(bad)}`);
    }
  }
});

test('appearance takes known looks only, with null for the installation default', () => {
  const reset = { design: null, baseTheme: null, accent: null, lastDarkTheme: 'command-deck', lastLightTheme: 'daylight' };
  assert.deepEqual(parseUserSetting('appearance', reset), reset);
  for (const design of DESIGNS) assert.equal(parseUserSetting('appearance', { ...reset, design })?.design, design);
  for (const accent of ACCENT_PRESETS) assert.equal(parseUserSetting('appearance', { ...reset, accent })?.accent, accent);
  for (const baseTheme of [...DARK_BASE_THEMES, ...LIGHT_BASE_THEMES]) {
    assert.equal(parseUserSetting('appearance', { ...reset, baseTheme })?.baseTheme, baseTheme);
  }
  assert.deepEqual(parseUserSetting('appearance', { ...reset, extra: 'x' }), reset);
  for (const bad of [
    null, undefined, 'paper', [], {}, { ...reset, design: 'x' }, { ...reset, baseTheme: 'x' }, { ...reset, accent: undefined },
    { ...reset, lastDarkTheme: 'paper' }, { ...reset, lastLightTheme: 'oled' }, { ...reset, lastDarkTheme: null },
  ]) assert.equal(parseUserSetting('appearance', bad), null, JSON.stringify(bad));
});

test('sidebar keeps the sections it knows, each once', () => {
  assert.deepEqual(parseUserSetting('sidebar', { collapsed: true, collapsedSections: [...NAV_SECTIONS] }), { collapsed: true, collapsedSections: [...NAV_SECTIONS] });
  assert.deepEqual(
    parseUserSetting('sidebar', { collapsed: false, collapsedSections: ['security', 'Verwaltung', 7, 'security', 'overview'] }),
    { collapsed: false, collapsedSections: ['overview', 'security'] },
  );
  for (const bad of [null, undefined, [], {}, { collapsed: 1, collapsedSections: [] }, { collapsed: false }, { collapsed: false, collapsedSections: { overview: true } }]) {
    assert.equal(parseUserSetting('sidebar', bad), null, JSON.stringify(bad));
  }
});

// theme-init.js runs before any module is loaded, so it has to name the light themes itself.
test('theme-init.js knows every light base theme', () => {
  const script = readFileSync(new URL('../../../frontend/public/theme-init.js', import.meta.url), 'utf8');
  const listed = /\[([^\]]*)\]\.indexOf/.exec(script)?.[1].match(/[a-z-]+/g);
  assert.deepEqual(listed, [...LIGHT_BASE_THEMES]);
});
