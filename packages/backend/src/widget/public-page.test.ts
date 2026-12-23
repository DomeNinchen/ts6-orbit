import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { visibleChannelIds } from './build-widget-tree.js';
import { widgetPublicRoutes, widgetDataCache } from '../routes/widget-public.routes.js';
import { widgetRoutes } from '../routes/widget.routes.js';
import { errorHandler } from '../middleware/error-handler.js';

/**
 * The public server page (#555): channel visibility is enforced in the backend for every public
 * answer, clients carry no private fields, and the readable path is validated and unique. The
 * routers are the real ones; the database and the TeamSpeak answers are small stand-ins (the real
 * server is exercised by hand against ts6-cq-test).
 */

// Tree: 1 Lobby, 2 Public (3 Sub, 4 Secret child), 5 Hidden (6 child of hidden), 7 New (created later)
const CHANNELS = [
  { cid: '1', pid: '0', channel_name: 'Lobby', channel_flag_password: '0' },
  { cid: '2', pid: '0', channel_name: 'Public', channel_flag_password: '0' },
  { cid: '3', pid: '2', channel_name: 'Sub', channel_flag_password: '1' },
  { cid: '4', pid: '2', channel_name: 'SecretChild', channel_flag_password: '0' },
  { cid: '5', pid: '0', channel_name: 'HiddenRoom', channel_flag_password: '0' },
  { cid: '6', pid: '5', channel_name: 'HiddenKid', channel_flag_password: '0' },
  { cid: '7', pid: '0', channel_name: 'NewChannel', channel_flag_password: '0' },
];
const client = (clid: number, cid: number, nick: string, groups = '8', status: Record<string, string> = {}) => ({
  clid: String(clid), cid: String(cid), client_type: '0', client_nickname: nick, client_away: '0', client_input_muted: '0', client_idle_time: '1000',
  client_servergroups: groups, client_unique_identifier: `uid-${clid}=`, connection_client_ip: '203.0.113.9', client_version: '6.0.0', ...status,
});
const CLIENTS = [
  // InLobby is away + mic muted (and long idle, which away hides), InSub idle for 6 minutes (#592)
  client(1, 1, 'InLobby', '8,9', { client_away: '1', client_input_muted: '1', client_idle_time: '900000' }), client(2, 3, 'InSub', '8', { client_idle_time: '360000' }), client(3, 4, 'InSecretChild'),
  client(4, 5, 'InHidden'), client(5, 6, 'InHiddenKid'), client(6, 7, 'InNew'),
  { clid: '9', cid: '1', client_type: '1', client_nickname: 'serveradmin' },
];
const GROUPS = [
  { sgid: '8', name: 'Guest', iconid: '0' },
  { sgid: '9', name: 'VIP', iconid: '123456' },
];

const widgets: any[] = [];
let nextId = 1;
const unique = (data: any, id?: number) => {
  if (data.publicPath && widgets.some((w) => w.publicPath === data.publicPath && w.id !== id)) throw Object.assign(new Error('unique'), { code: 'P2002' });
};
const withServer = (w: any) => w && { ...w, serverConfig: { id: 1, name: 'Test', host: '10.0.0.5' } };
const prisma = {
  widget: {
    findUnique: async ({ where }: any) => withServer(widgets.find((w) => (where.id !== undefined ? w.id === where.id : where.token !== undefined ? w.token === where.token : w.publicPath === where.publicPath))),
    findMany: async () => widgets.map(withServer),
    create: async ({ data }: any) => {
      unique(data);
      const w = {
        id: nextId++, enabled: true, theme: 'dark', showChannelTree: true, showClients: true, hideEmptyChannels: false, maxChannelDepth: 5,
        displayMode: 'simple', publicPath: null, channelVisibility: 'all', visibleChannels: '[]', publicAddress: '',
        aboutEnabled: false, about: '', rulesEnabled: false, rules: '', faqEnabled: false, faq: '[]', ...data,
      };
      widgets.push(w);
      return withServer(w);
    },
    update: async ({ where, data }: any) => {
      unique(data, where.id);
      const w = widgets.find((x) => x.id === where.id);
      Object.assign(w, data);
      return withServer(w);
    },
    delete: async ({ where }: any) => widgets.splice(widgets.findIndex((w) => w.id === where.id), 1),
  },
  tsServerConfig: { findUnique: async () => ({ id: 1, host: '10.0.0.5' }) },
  appSetting: { findUnique: async () => null },
  userServerAccess: { findUnique: async () => null },
};
const ts = {
  execute: async (_sid: number, cmd: string, opts?: Record<string, string>) => {
    if (cmd === 'serverinfo') return [{ virtualserver_name: 'Srv', virtualserver_port: '9987', virtualserver_maxclients: '32', virtualserver_uptime: '1' }];
    // like TS6: the password flag only comes with -flags
    if (cmd === 'channellist') return opts && '-flags' in opts ? CHANNELS : CHANNELS.map(({ channel_flag_password: _, ...rest }) => rest);
    // like TS6: away / mute / idle only come with -away / -voice / -times (#592)
    if (cmd === 'clientlist') {
      const without = (rows: any[], flag: string, keys: string[]) => (opts && flag in opts ? rows : rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !keys.includes(k)))));
      return without(without(without(CLIENTS, '-away', ['client_away']), '-voice', ['client_input_muted']), '-times', ['client_idle_time']);
    }
    if (cmd === 'servergrouplist') return GROUPS;
    return [];
  },
};

const app = express();
app.use(express.json({ limit: '10mb' })); // as in app.ts
app.locals.prisma = prisma;
app.locals.connectionPool = { getClient: () => ts };
app.locals.voiceBotManager = { ownIdentityUids: () => new Set<string>() };
app.use('/api/widget', widgetPublicRoutes);
app.use('/api/widgets', (req, _res, next) => { (req as any).user = { id: 1, role: 'admin' }; next(); }, widgetRoutes);
app.use(errorHandler);
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => server.close());

const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* svg */ }
  return { status: res.status, text, json };
};

test('selected channels: a channel shows only with all its parents; later channels stay hidden', () => {
  const shown = visibleChannelIds(CHANNELS, 'selected', [1, 2, 3, 6]);
  assert.deepEqual([...shown].sort(), [1, 2, 3]); // 6 is picked, but its parent 5 is not
  assert.equal(visibleChannelIds(CHANNELS, 'all', []).size, CHANNELS.length);
  assert.equal(visibleChannelIds(CHANNELS, 'selected', []).size, 0);
  // a loop in a broken list does not hang and shows nothing of it
  assert.equal(visibleChannelIds([{ cid: 1, pid: 2 }, { cid: 2, pid: 1 }], 'selected', [1, 2]).size, 0);
});

test('hidden channels and their clients reach neither /data, the images nor the online count', async () => {
  const created = await call('POST', '/api/widgets', {
    name: 'Page', serverConfigId: 1, virtualServerId: 1, displayMode: 'page', channelVisibility: 'selected', visibleChannels: [1, 2, 3],
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.json.visibleChannels, [1, 2, 3]);
  const token = created.json.token;

  const data = await call('GET', `/api/widget/${token}/data`);
  assert.equal(data.status, 200);
  for (const hidden of ['SecretChild', 'HiddenRoom', 'HiddenKid', 'NewChannel', 'InSecretChild', 'InHidden', 'InHiddenKid', 'InNew']) {
    assert.ok(!data.text.includes(hidden), `${hidden} leaked into /data`);
  }
  assert.ok(data.text.includes('InLobby') && data.text.includes('InSub'));
  assert.equal(data.json.onlineUsers, 2, 'the count covers the visible channels only');
  // a password channel is shown, marked, so the page gives it no join link
  const sub = data.json.channelTree.find((n: any) => n.cid === 2).children.find((n: any) => n.cid === 3);
  assert.equal(sub.hasPassword, true);
  const picker = await call('GET', '/api/widgets/channels?serverConfigId=1&virtualServerId=1');
  assert.equal(picker.json.find((c: any) => c.cid === 3).hasPassword, true);

  for (const img of ['image.svg']) {
    const res = await call('GET', `/api/widget/${token}/${img}`);
    assert.equal(res.status, 200);
    for (const hidden of ['HiddenRoom', 'InHidden', 'NewChannel', 'InNew']) assert.ok(!res.text.includes(hidden), `${hidden} leaked into ${img}`);
  }
});

test('public clients carry no unique ID, IP address or version; the page gets only icon groups', async () => {
  const w = await call('POST', '/api/widgets', { name: 'All', serverConfigId: 1, displayMode: 'page' });
  const data = await call('GET', `/api/widget/${w.json.token}/data`);
  for (const secret of ['uid-', '203.0.113.9', '6.0.0', 'client_unique_identifier', 'connection_client_ip', 'serveradmin']) {
    assert.ok(!data.text.includes(secret), `${secret} leaked`);
  }
  assert.deepEqual(data.json.serverGroups, [{ sgid: 9, name: 'VIP', iconId: 123456 }]);
  const lobby = data.json.channelTree.find((n: any) => n.cid === 1);
  assert.deepEqual(lobby.clients[0].groups, [9]);
  // the simple widget stays as it was: no groups
  const simple = await call('POST', '/api/widgets', { name: 'Simple', serverConfigId: 1 });
  const simpleData = await call('GET', `/api/widget/${simple.json.token}/data`);
  assert.equal(simpleData.json.serverGroups, undefined);
  assert.ok(!simpleData.text.includes('"groups"'));
});

test('icons: only those of groups shown on the page', async () => {
  const w = await call('POST', '/api/widgets', { name: 'Icons', serverConfigId: 1, displayMode: 'page' });
  // 999 belongs to no group on the page: refused before any file transfer is tried
  assert.equal((await call('GET', `/api/widget/${w.json.token}/icon/999`)).status, 404);
  assert.equal((await call('GET', `/api/widget/${w.json.token}/icon/abc`)).status, 404);
});

test('readable path: validated, unique, lowercase, and only for a page', async () => {
  const w = await call('POST', '/api/widgets', { name: 'Named', serverConfigId: 1, displayMode: 'page', publicPath: 'My-Server' });
  assert.equal(w.status, 201);
  assert.equal(w.json.publicPath, 'my-server');
  assert.equal((await call('GET', '/api/widget/s/my-server/data')).status, 200);

  const taken = await call('POST', '/api/widgets', { name: 'Twin', serverConfigId: 1, displayMode: 'page', publicPath: 'my-server' });
  assert.equal(taken.status, 409);
  assert.equal(taken.json.code, 'PUBLIC_PATH_TAKEN');

  for (const bad of ['ab', '-abc', 'abc-', 'a b c', 'ab/c', 'äöü', '../x', 'a'.repeat(41), 'abc?x=1']) {
    const res = await call('POST', '/api/widgets', { name: 'Bad', serverConfigId: 1, publicPath: bad });
    assert.equal(res.status, 400, `"${bad}" accepted`);
  }
  // switched back to the simple widget, the path no longer answers
  await call('PATCH', `/api/widgets/${w.json.id}`, { displayMode: 'simple' });
  assert.equal((await call('GET', '/api/widget/s/my-server/data')).status, 404);
  assert.equal((await call('GET', '/api/widget/s/does-not-exist/data')).status, 404);
});

test('settings are validated; a change empties the cache', async () => {
  const w = await call('POST', '/api/widgets', { name: 'V', serverConfigId: 1, displayMode: 'page' });
  for (const body of [
    { displayMode: 'huge' }, { channelVisibility: 'some' }, { visibleChannels: [1, 'x'] }, { visibleChannels: [-1] },
    { publicAddress: 'host?port=1&cid=2' }, { publicAddress: 'ts3server://x' }, { theme: '__proto__' }, { enabled: 'no' },
  ]) {
    assert.equal((await call('PATCH', `/api/widgets/${w.json.id}`, body)).status, 400, JSON.stringify(body));
  }
  await call('GET', `/api/widget/${w.json.token}/data`);
  assert.ok(widgetDataCache.has(w.json.token));
  const ok = await call('PATCH', `/api/widgets/${w.json.id}`, { publicAddress: 'ts.example.org' });
  assert.equal(ok.status, 200);
  assert.ok(!widgetDataCache.has(w.json.token));
  assert.equal((await call('GET', `/api/widget/${w.json.token}/data`)).json.serverHost, 'ts.example.org');
});

// --- Stage 2: rules and FAQ ---

test('rules and FAQ: saved, read back in order, and sent only when on, not empty and in page mode', async () => {
  const w = await call('POST', '/api/widgets', { name: 'Sections', serverConfigId: 1, displayMode: 'page' });
  const faq = [{ question: ' First? ', answer: 'One' }, { question: 'Second?', answer: 'Two' }];
  const saved = await call('PATCH', `/api/widgets/${w.json.id}`, { rulesEnabled: true, rules: '# Rules\nBe nice', faqEnabled: true, faq });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.faq, [{ question: 'First?', answer: 'One' }, { question: 'Second?', answer: 'Two' }]);
  let data = (await call('GET', `/api/widget/${w.json.token}/data`)).json;
  assert.equal(data.rules, '# Rules\nBe nice');
  assert.deepEqual(data.faq.map((e: any) => e.question), ['First?', 'Second?']);

  // reordering = sending the list in the new order
  await call('PATCH', `/api/widgets/${w.json.id}`, { faq: [faq[1], faq[0]] });
  data = (await call('GET', `/api/widget/${w.json.token}/data`)).json;
  assert.deepEqual(data.faq.map((e: any) => e.question), ['Second?', 'First?']);

  // switched off: the text stays stored, but nothing of it is public
  await call('PATCH', `/api/widgets/${w.json.id}`, { rulesEnabled: false, faqEnabled: false });
  const off = await call('GET', `/api/widget/${w.json.token}/data`);
  assert.ok(!('rules' in off.json) && !('faq' in off.json));
  assert.ok(!off.text.includes('Be nice') && !off.text.includes('Second?'));
  assert.equal((await call('GET', '/api/widgets')).json.find((x: any) => x.id === w.json.id).rules, '# Rules\nBe nice');

  // on but empty (only blanks / no entries): no section either
  await call('PATCH', `/api/widgets/${w.json.id}`, { rulesEnabled: true, rules: '  \n ', faqEnabled: true, faq: [] });
  const empty = (await call('GET', `/api/widget/${w.json.token}/data`)).json;
  assert.ok(!('rules' in empty) && !('faq' in empty));

  // the simple widget never carries them
  await call('PATCH', `/api/widgets/${w.json.id}`, { rules: 'Visible?', faq, displayMode: 'simple' });
  const simple = await call('GET', `/api/widget/${w.json.token}/data`);
  assert.ok(!simple.text.includes('Visible?') && !simple.text.includes('First?'));
});

test('about us (#583): saved, and sent only when on, not empty and in page mode; limits checked', async () => {
  const w = await call('POST', '/api/widgets', { name: 'About', serverConfigId: 1, displayMode: 'page' });
  const patch = (body: any) => call('PATCH', `/api/widgets/${w.json.id}`, body);
  const about = async () => (await call('GET', `/api/widget/${w.json.token}/data`)).json.about;
  assert.equal(await about(), undefined);
  assert.equal((await patch({ aboutEnabled: true, about: '# Hi\nWho we are' })).json.about, '# Hi\nWho we are');
  assert.equal(await about(), '# Hi\nWho we are');
  await patch({ aboutEnabled: false });
  assert.equal(await about(), undefined);
  assert.equal((await call('GET', '/api/widgets')).json.find((x: any) => x.id === w.json.id).about, '# Hi\nWho we are');
  await patch({ aboutEnabled: true, about: ' \n ' });
  assert.equal(await about(), undefined);
  await patch({ about: 'Hidden?', displayMode: 'simple' });
  assert.equal(await about(), undefined);
  for (const body of [{ aboutEnabled: 'yes' }, { about: 5 }, { about: 'x'.repeat(20_001) }]) assert.equal((await patch(body)).status, 400);
  assert.equal((await patch({ about: 'x'.repeat(20_000) })).status, 200);
});

test('rules and FAQ: limits and types are checked at the boundary', async () => {
  const w = await call('POST', '/api/widgets', { name: 'Limits', serverConfigId: 1, displayMode: 'page' });
  const entry = { question: 'Q', answer: 'A' };
  for (const body of [
    { rulesEnabled: 'yes' }, { faqEnabled: 1 }, { rules: 5 }, { rules: 'x'.repeat(20_001) },
    { faq: 'nope' }, { faq: [{ question: 'Q' }] }, { faq: [{ question: '  ', answer: 'A' }] }, { faq: [{ question: 'Q', answer: '' }] },
    { faq: [{ question: 'q'.repeat(201), answer: 'A' }] }, { faq: [{ question: 'Q', answer: 'a'.repeat(4001) }] },
    { faq: Array.from({ length: 51 }, () => entry) }, { faq: [null] },
  ]) {
    assert.equal((await call('PATCH', `/api/widgets/${w.json.id}`, body)).status, 400, JSON.stringify(body).slice(0, 80));
  }
  const max = await call('PATCH', `/api/widgets/${w.json.id}`, {
    rules: 'x'.repeat(20_000), faq: Array.from({ length: 50 }, () => ({ question: 'q'.repeat(200), answer: 'a'.repeat(4000) })),
  });
  assert.equal(max.status, 200);
  // extra fields of an entry are not stored
  const extra = await call('PATCH', `/api/widgets/${w.json.id}`, { faq: [{ question: 'Q', answer: 'A', html: '<b>x</b>' }] });
  assert.deepEqual(extra.json.faq, [entry]);
});

test('rules and FAQ: markup in the text is delivered as plain text for the page to render safely', async () => {
  const w = await call('POST', '/api/widgets', { name: 'Xss', serverConfigId: 1, displayMode: 'page' });
  const evil = '<script>alert(1)</script> [x](javascript:alert(1)) <img src=x onerror=alert(1)>';
  await call('PATCH', `/api/widgets/${w.json.id}`, { rulesEnabled: true, rules: evil, faqEnabled: true, faq: [{ question: evil, answer: evil }] });
  const res = await fetch(`${base}/api/widget/${w.json.token}/data`);
  assert.match(res.headers.get('content-type') ?? '', /application\/json/);
  const data: any = await res.json();
  assert.equal(data.rules, evil);
  assert.equal(data.faq[0].answer, evil);
});

// --- #582: switched off ---

test('switched off: every public address answers like an unknown widget, cached or in flight; on again brings all back', async () => {
  const w = (await call('POST', '/api/widgets', { name: 'Switch', serverConfigId: 1, displayMode: 'page', publicPath: 'switch-page' })).json;
  assert.equal(w.enabled, true);
  const paths = (token: string, path: string) => [
    `/${token}/data`, `/${token}/image.svg`, `/${token}/image.png`, `/${token}/icon/123456`, `/s/${path}/data`, `/s/${path}/icon/123456`,
  ];
  const answers = async (token: string, path: string) => Promise.all(paths(token, path).map(async (p) => {
    const { status, text } = await call('GET', `/api/widget${p}`);
    return { status, text };
  }));
  const isUp = async () => assert.deepEqual(
    await Promise.all([`/${w.token}/data`, `/${w.token}/image.svg`, `/${w.token}/image.png`, '/s/switch-page/data'].map(async (p) => (await call('GET', `/api/widget${p}`)).status)),
    [200, 200, 200, 200],
  );
  await isUp();

  // a request that is still waiting for TeamSpeak while the widget is switched off fills the cache afterwards
  widgetDataCache.delete(w.token);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const execute = ts.execute;
  let asked!: () => void;
  const reached = new Promise<void>((r) => { asked = r; });
  ts.execute = async (...args) => { asked(); await gate; return execute(...args); };
  const waiting = call('GET', `/api/widget/${w.token}/data`);
  await reached;
  const off = await call('PATCH', `/api/widgets/${w.id}`, { enabled: false });
  ts.execute = execute;
  release();
  await waiting;
  assert.ok(widgetDataCache.has(w.token), 'the late answer was cached, so this test covers the case');

  assert.equal(off.status, 200);
  assert.deepEqual(await answers(w.token, 'switch-page'), await answers('unknown-token', 'unknown-page'));
  assert.ok((await answers(w.token, 'switch-page')).every((a) => a.status === 404));
  assert.deepEqual([off.json.enabled, off.json.token, off.json.publicPath, off.json.displayMode], [false, w.token, 'switch-page', 'page']);
  // the path stays taken, and other settings can be changed without switching the widget on
  assert.equal((await call('POST', '/api/widgets', { name: 'Thief', serverConfigId: 1, displayMode: 'page', publicPath: 'switch-page' })).status, 409);
  assert.equal((await call('PATCH', `/api/widgets/${w.id}`, { name: 'Renamed' })).json.enabled, false);

  await call('PATCH', `/api/widgets/${w.id}`, { enabled: true });
  await isUp();
});

// --- #592: client status ---

test('client status: away, muted and idle reach the page; idle only as yes/no, never the time', async () => {
  const w = await call('POST', '/api/widgets', { name: 'Status', serverConfigId: 1, displayMode: 'page' });
  const data = await call('GET', `/api/widget/${w.json.token}/data`);
  const lobby = data.json.channelTree.find((n: any) => n.cid === 1).clients[0];
  assert.equal(lobby.nickname, 'InLobby');
  assert.equal(lobby.isAway, true);
  assert.equal(lobby.isMuted, true);
  assert.equal(lobby.isIdle, false, 'away wins over idle, as in the dashboard');
  const sub = data.json.channelTree.find((n: any) => n.cid === 2).children.find((n: any) => n.cid === 3).clients[0];
  assert.deepEqual([sub.isAway, sub.isMuted, sub.isIdle], [false, false, true]);
  for (const secret of ['client_idle_time', '360000', '900000', 'client_away_message']) {
    assert.ok(!data.text.includes(secret), `${secret} leaked`);
  }

  // the simple widget gets away/muted too (now also in the image), but no idle
  const simple = await call('POST', '/api/widgets', { name: 'StatusSimple', serverConfigId: 1 });
  const simpleData = await call('GET', `/api/widget/${simple.json.token}/data`);
  assert.equal(simpleData.json.channelTree.find((n: any) => n.cid === 1).clients[0].isAway, true);
  assert.ok(!simpleData.text.includes('isIdle'));
  const svg = await call('GET', `/api/widget/${simple.json.token}/image.svg`);
  assert.ok(svg.text.includes('InLobby [away] [muted]'));
});