import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { connect, createServer, type AddressInfo } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import express from 'express';
import { buildWidgetTree, visibleChannelIds } from './build-widget-tree.js';
import { widgetPublicRoutes, widgetDataCache } from '../routes/widget-public.routes.js';
import { widgetRoutes } from '../routes/widget.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import { ssrfSafeAxiosOptions } from '../utils/url-validator.js';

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
// Banners (#604) by channel: which file each one names. Only given out with -banners, like TS6.
const image = (cid: number, filename: string) => `ts3image://10.0.0.5?port=9987&channel=${cid}&path=/&filename=${filename}`;
const BANNERS: Record<string, string> = {
  1: image(1, 'own.png'), 2: image(5, 'other%20channel.png'), 3: image(2, 'big.png'), 4: image(3, 'in-password-channel.png'),
  5: image(1, 'own.png'), 6: image(7, 'locked.png'), 7: 'http://tracker.example/x.png',
};
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(500, 1)]);
const FILES: Record<string, Buffer> = { '1/own.png': PNG, '5/other channel.png': PNG, '2/big.png': Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]), '7/locked.png': PNG, '3/in-password-channel.png': PNG };
/** Needed download power of channel 7, and what the default server group (8) has. */
const power = { needed: 75, guest: 25 };
// Icons (#671) by channel. Only given out with -icon, like TS6. A checksum above 2^31 may come signed; 200 is the client's own picture.
const ICONS: Record<string, string> = { 1: '-1537025172', 2: '777001', 3: '200', 5: '777005', 6: '777005', 7: '777007' };
Object.assign(FILES, { '0/icon_123456': PNG, '0/icon_2757942124': PNG, '0/icon_777001': Buffer.from('no picture'), '0/icon_777005': PNG });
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
        id: nextId++, enabled: true, theme: 'dark', showChannelTree: true, showClients: true, hideEmptyChannels: false, showBanners: false, bannerChannels: '[]', maxChannelDepth: 5,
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
    if (cmd === 'serverinfo') return [{ virtualserver_name: 'Srv', virtualserver_port: '9987', virtualserver_maxclients: '32', virtualserver_uptime: '1', virtualserver_default_server_group: '8' }];
    // like TS6: the password flag only comes with -flags
    if (cmd === 'channellist') {
      let rows: any[] = opts && '-flags' in opts ? CHANNELS : CHANNELS.map(({ channel_flag_password: _, ...rest }) => rest);
      if (opts && '-icon' in opts) rows = rows.map((ch) => ({ ...ch, channel_icon_id: ICONS[ch.cid] ?? '0' }));
      return opts && '-banners' in opts ? rows.map((ch) => ({ ...ch, channel_banner_gfx_url: BANNERS[ch.cid], channel_banner_mode: '2' })) : rows;
    }
    if (cmd === 'channelpermlist') return opts?.cid === '7' ? [{ permsid: 'i_ft_needed_file_download_power', permvalue: String(power.needed) }] : [];
    if (cmd === 'servergrouppermlist') return opts?.sgid === '8' ? [{ permsid: 'i_ft_file_download_power', permvalue: String(power.guest) }] : [];
    // like TS6: away / mute / idle only come with -away / -voice / -times (#592)
    if (cmd === 'clientlist') {
      const without = (rows: any[], flag: string, keys: string[]) => (opts && flag in opts ? rows : rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !keys.includes(k)))));
      return without(without(without(CLIENTS, '-away', ['client_away']), '-voice', ['client_input_muted']), '-times', ['client_idle_time']);
    }
    if (cmd === 'servergrouplist') return GROUPS;
    return [];
  },
};

// TeamSpeak's file transfer: a ticket over SSH, then the bytes over TCP for its key. Connection 2 names a port nobody listens on.
const ticketsAsked: string[] = [];
const fileServer = createServer((socket) => {
  socket.on('error', () => {});
  socket.once('data', (key) => socket.end(FILES[Buffer.from(key.toString(), 'hex').toString()]));
}).listen(0, '127.0.0.1');
const flooding = { configId: 0, times: 0, at: 0, pause: 0 };
const executeCommand = async (configId: number, _sid: number, command: string) => {
  const param = (name: string) => new RegExp(`${name}=(\\S*)`).exec(command)?.[1] ?? '';
  const file = param('cid') + param('name').replace(/\\s/g, ' ').replace(/\\\//g, '/');
  ticketsAsked.push(file);
  if (configId === flooding.configId) {
    flooding.pause = Date.now() - flooding.at;
    if (flooding.times-- > 0) { flooding.at = Date.now(); throw new Error('TS error 524: client is flooding - please wait 1 seconds'); }
  }
  if (!FILES[file]) return 'status=2051 msg=file\\snot\\sfound';
  return `ftkey=${Buffer.from(file).toString('hex')} port=${configId === 2 ? 1 : (fileServer.address() as AddressInfo).port} size=${FILES[file].length} ip=127.0.0.1`;
};

const app = express();
app.use(express.json({ limit: '10mb' })); // as in app.ts
app.locals.prisma = prisma;
app.locals.connectionPool = { getClient: () => ts };
app.locals.botEngine = { getEventBridge: () => ({ executeCommand }) };
app.locals.voiceBotManager = { ownIdentityUids: () => new Set<string>() };
app.use('/api/widget', widgetPublicRoutes);
app.use('/api/widgets', (req, _res, next) => { (req as any).user = { id: 1, role: 'admin' }; next(); }, widgetRoutes);
app.use(errorHandler);
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { server.close(); fileServer.close(); });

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

test('channel icons (#671): only those of channels in the tree, none of a hidden one', async () => {
  const w = (await call('POST', '/api/widgets', { name: 'Channel icons', serverConfigId: 1, displayMode: 'page', publicPath: 'icon-page' })).json;
  const iconsOf = async () => {
    const found: Record<number, number> = {};
    const walk = (nodes: any[]) => nodes.forEach((n) => { if ('iconId' in n) found[n.cid] = n.iconId; walk(n.children); });
    walk((await call('GET', `/api/widget/${w.token}/data`)).json.channelTree);
    return found;
  };
  const get = (iconId: number | string, at = w.token) => fetch(`${base}/api/widget/${at}/icon/${iconId}`);
  const status = async (...ids: (number | string)[]) => Promise.all(ids.map(async (id) => (await get(id)).status));

  // the signed one unsigned; the built-in one (200) of channel 3 is no file
  assert.deepEqual(await iconsOf(), { 1: 2757942124, 2: 777001, 5: 777005, 6: 777005, 7: 777007 });
  for (const at of [w.token, 's/icon-page']) {
    const res = await get(2757942124, at);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.match(res.headers.get('content-security-policy') ?? '', /sandbox/);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
  }
  assert.equal(ticketsAsked.filter((file) => file === '0/icon_2757942124').length, 1, 'fetched once for all widgets, then from memory');
  assert.deepEqual(await status(123456, 777005), [200, 200], 'a group icon; an icon two channels share');
  assert.deepEqual(await status(777001, 777007), [404, 404], 'no picture; gone from the server');
  ticketsAsked.length = 0;
  assert.deepEqual(await status('-1537025172', 200, 0, 'NaN'), [404, 404, 404, 404]);

  // 5 is picked, its icon is in memory already; 6 lies below it and has the same one
  await call('PATCH', `/api/widgets/${w.id}`, { channelVisibility: 'selected', visibleChannels: [1, 6] });
  assert.deepEqual(await iconsOf(), { 1: 2757942124 });
  assert.deepEqual(await status(2757942124, 777005, 777007), [200, 404, 404]);
  // without the channel tree only the group icons are left, and nobody shows one there
  await call('PATCH', `/api/widgets/${w.id}`, { channelVisibility: 'all', showChannelTree: false });
  assert.deepEqual(await status(2757942124, 123456), [404, 404]);
  assert.deepEqual(ticketsAsked, [], 'refused before TeamSpeak is asked for the file');
});

test('channel icons: the simple widget has them too, but no group icons; a spacer has none', async () => {
  const w = (await call('POST', '/api/widgets', { name: 'Simple icons', serverConfigId: 1 })).json;
  const status = async (id: number) => (await fetch(`${base}/api/widget/${w.token}/icon/${id}`)).status;
  assert.deepEqual([await status(2757942124), await status(123456)], [200, 404]);
  const [spacer, room] = buildWidgetTree([
    { cid: '1', pid: '0', channel_name: '[cspacer1]TALK', channel_flag_permanent: '1', channel_icon_id: '777005' },
    { cid: '2', pid: '0', channel_name: 'Room', channel_flag_permanent: '1', channel_icon_id: '777005' },
  ], [], 5, true);
  assert.deepEqual(['iconId' in spacer, room.iconId], [false, 777005]);
});

const noFfmpeg = spawnSync('prlimit', ['ffmpeg', '-version']).status !== 0 && 'ffmpeg or prlimit is missing';
test('channel icons: drawn in the image; one that cannot be read keeps the #', { skip: noFfmpeg }, async () => {
  FILES['0/icon_777007'] = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGP4z8DwnwGMgRQAH+4D/dJQfRoAAAAASUVORK5CYII=', 'base64');
  // connection 5: nothing is remembered of it; the icon of channel 1 has only the first bytes of a PNG
  const w = (await call('POST', '/api/widgets', { name: 'Drawn', serverConfigId: 5, channelVisibility: 'selected', visibleChannels: [1, 7] })).json;
  const svg = (await call('GET', `/api/widget/${w.token}/image.svg`)).text;
  assert.ok(svg.includes('<use href="#icon-777007"'));
  assert.ok(!svg.includes('icon-2757942124'));
  assert.equal(svg.match(/>#</g)!.length, 1);
  delete FILES['0/icon_777007'];
});

test('icons: told to wait, the manager waits once, then leaves the server alone', async () => {
  const get = async (w: any, iconId: number) => (await fetch(`${base}/api/widget/${w.token}/icon/${iconId}`)).status;
  const create = async (serverConfigId: number) => (await call('POST', '/api/widgets', { name: 'Flood', serverConfigId })).json;
  // connection 3 answers again after one wait, 4 does not
  const [recovers, blocked] = [await create(3), await create(4)];
  Object.assign(flooding, { configId: 3, times: 1 });
  ticketsAsked.length = 0;
  assert.equal(await get(recovers, 2757942124), 200);
  assert.ok(flooding.pause >= 1000, `asked again after ${flooding.pause} ms, TeamSpeak named one second`);
  assert.equal(await get(recovers, 777005), 200);
  assert.equal(ticketsAsked.length, 3);
  Object.assign(flooding, { configId: 4, times: 99 });
  ticketsAsked.length = 0;
  assert.deepEqual(await Promise.all([get(blocked, 2757942124), get(blocked, 777005)]), [404, 404]);
  // which of the two requests arrives first is open
  assert.deepEqual(ticketsAsked, [ticketsAsked[0], ticketsAsked[0]], 'the second icon is not asked for');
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
    { publicAddress: 'host?port=1&cid=2' }, { publicAddress: 'ts3server://x' }, { theme: '__proto__' }, { enabled: 'no' }, { showBanners: 'no' },
    { bannerChannels: 7 }, { bannerChannels: ['7'] }, { bannerChannels: [0] },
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

// --- #604: channel banners ---

test('banners: only those a guest could see too, only of shown channels, and no address reaches the visitor', async () => {
  const w = (await call('POST', '/api/widgets', { name: 'Banners', serverConfigId: 1, displayMode: 'page', publicPath: 'banner-page', showBanners: true })).json;
  const data = await call('GET', `/api/widget/${w.token}/data`);
  const marked: number[] = [];
  const walk = (nodes: any[]) => nodes.forEach((n) => { if (n.banner) marked.push(n.cid); walk(n.children); });
  walk(data.json.channelTree);
  // 4: the file is in a password channel; 7: http, which the client does not load either
  assert.deepEqual(marked.sort(), [1, 2, 3, 5, 6]);
  assert.deepEqual(Object.keys(data.json.channelTree[0].banner).sort(), ['key', 'mode']);
  for (const secret of ['ts3image', 'own.png', 'tracker.example', 'in-password-channel']) assert.ok(!data.text.includes(secret), `${secret} leaked`);

  const get = (cid: number | string, at = w.token) => fetch(`${base}/api/widget/${at}/banner/${cid}`);
  for (const at of [w.token, 's/banner-page']) {
    const own = await get(1, at);
    assert.equal(own.status, 200);
    assert.equal(own.headers.get('content-type'), 'image/png');
    assert.match(own.headers.get('content-security-policy') ?? '', /sandbox/);
    assert.deepEqual(Buffer.from(await own.arrayBuffer()), PNG);
  }
  assert.equal((await get(2)).status, 200, 'a file of another open channel');
  assert.equal((await get(3)).status, 404, 'over 2 MB');
  ticketsAsked.length = 0;
  assert.equal((await get(6)).status, 404, 'needs more download power than a guest has');
  for (const cid of [4, 7, 999, 'abc', '1e0x']) assert.equal((await get(cid)).status, 404, String(cid));
  assert.deepEqual(ticketsAsked, [], 'refused before TeamSpeak is asked for the file');

  // a channel that is not shown gives no banner, not even one that is already in the cache
  await call('PATCH', `/api/widgets/${w.id}`, { channelVisibility: 'selected', visibleChannels: [2] });
  assert.deepEqual([(await get(1)).status, (await get(2)).status], [404, 200]);
  await call('PATCH', `/api/widgets/${w.id}`, { channelVisibility: 'all', showBanners: false });
  assert.equal((await get(1)).status, 404);
  assert.ok(!(await call('GET', `/api/widget/${w.token}/data`)).text.includes('"banner"'));
  await call('PATCH', `/api/widgets/${w.id}`, { showBanners: true, enabled: false });
  assert.equal((await get(1)).status, 404);
});

test('banners: a file that is no picture is refused; enough guest power opens a channel', async () => {
  BANNERS[1] = image(1, 'page.html');
  BANNERS[6] = image(7, 'locked2.png');
  FILES['1/page.html'] = Buffer.from('<html><script>alert(1)</script></html>');
  FILES['7/locked2.png'] = PNG;
  power.guest = 75;
  const w = (await call('POST', '/api/widgets', { name: 'Banners 2', serverConfigId: 1, showBanners: true })).json;
  assert.equal((await call('GET', `/api/widget/${w.token}/banner/1`)).status, 404);
  assert.equal((await call('GET', `/api/widget/${w.token}/banner/6`)).status, 200);
});

test('banners: a released channel needs no guest power, in the releasing widget only, until it is taken back (#637)', async () => {
  power.guest = 25;
  // 4 shows a file of the password channel 3, 5 and 6 one each of channel 7, which needs more power than a guest has
  Object.assign(BANNERS, { 4: image(3, 'in-password-channel.png'), 5: image(7, 'r1.png'), 6: image(7, 'r2.png') });
  Object.assign(FILES, { '7/r1.png': PNG, '7/r2.png': PNG });
  const create = async (bannerChannels?: number[]) => (await call('POST', '/api/widgets', { name: 'R', serverConfigId: 1, showBanners: true, bannerChannels })).json;
  const get = async (w: any, cid: number) => (await fetch(`${base}/api/widget/${w.token}/banner/${cid}`)).status;
  const [strict, open] = [await create(), await create([3, 7])];
  assert.deepEqual([strict.bannerChannels, open.bannerChannels], [[], [3, 7]]);

  // the same file for both widgets, asked for in both orders
  assert.deepEqual([await get(strict, 5), await get(open, 5)], [404, 200]);
  assert.deepEqual([await get(open, 6), await get(strict, 6)], [200, 404]);
  assert.equal(await get(open, 4), 404, 'a channel with a password stays out');
  assert.equal(await get(await create([5]), 5), 404, 'the channel that holds the file counts, not the one that shows it');

  // taken back or switched off while a request still waits for TeamSpeak
  const execute = ts.execute;
  for (const change of [{ enabled: false }, { showBanners: false }, { bannerChannels: [] }]) {
    await call('PATCH', `/api/widgets/${open.id}`, { enabled: true, showBanners: true });
    let release!: () => void, asked!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const reached = new Promise<void>((r) => { asked = r; });
    ts.execute = async (...args) => { asked(); await gate; return execute(...args); };
    const waiting = get(open, 5);
    await reached;
    assert.equal((await call('PATCH', `/api/widgets/${open.id}`, change)).status, 200);
    ts.execute = execute;
    release();
    assert.deepEqual([await waiting, await get(open, 5), await get(open, 6)], [404, 404, 404], JSON.stringify(change));
  }
});

test('banners: the log names the reason once per kept answer, and of a web address only the host (#637)', async (t) => {
  const log = t.mock.method(console, 'warn', () => {});
  const reason = async (url: string, serverConfigId = 1, lines = 1) => {
    BANNERS[1] = url;
    log.mock.resetCalls();
    const w = (await call('POST', '/api/widgets', { name: 'Log', serverConfigId, showBanners: true })).json;
    for (let i = 0; i < 2; i++) assert.equal((await fetch(`${base}/api/widget/${w.token}/banner/1`)).status, 404);
    assert.equal(log.mock.callCount(), lines, 'one line for two requests');
    return String(log.mock.calls[0]?.arguments[0]);
  };
  Object.assign(FILES, { '7/l1.png': PNG, '1/l2.png': FILES['2/big.png'], '1/l3.png': Buffer.from('<?xml version="1.0"?><config/>') });
  assert.match(await reason(image(7, 'l1.png')), /^\[Banner\] 1\/1: \/l1\.png of channel 7 is not shown: the channel needs download power 75, a guest has 25/);
  assert.match(await reason(image(1, 'l2.png')), /2097660 bytes, the limit is 2097152/);
  assert.match(await reason(image(1, 'l3.png')), /not a picture$/);
  assert.match(await reason(image(1, 'gone.png')), /TeamSpeak error 2051: file not found/);
  assert.match(await reason(image(1, 'own.png'), 2), /ECONNREFUSED/);
  await reason(image(1, 'l3.png'), 2, 0); // left alone for a while after a failure, which is in the log already
  assert.equal(await reason('https://user:secret@127.0.0.1/x.png?token=secret'), '[Banner] picture from 127.0.0.1 is not shown: Private/reserved IP addresses are blocked');
});

test('banners from the web: https only, 2 MB, pictures only, never a private address, also after a redirect', async () => {
  const hits: string[] = [];
  const web = createHttpServer((req, res) => {
    const path = req.url!;
    hits.push(path);
    if (path.startsWith('/to?')) return void res.writeHead(302, { location: decodeURIComponent(path.slice(4)) }).end();
    if (path === '/missing.png') return void res.writeHead(404).end(PNG);
    if (path === '/big.png') return void res.end(FILES['2/big.png']); // no content-length: stopped while it streams
    if (path === '/bomb.png') return void res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(FILES['2/big.png']));
    res.writeHead(200, { 'content-type': 'text/html' }).end(path === '/page.png' ? '<html></html>' : PNG);
  }).listen(0, '127.0.0.1');
  after(() => { web.close(); });
  // The guards run as in production; only the finished connection to a public address leads to the local server, without TLS.
  const agent = ssrfSafeAxiosOptions.httpsAgent as any;
  const createConnection = agent.createConnection;
  agent.createConnection = () => connect((web.address() as AddressInfo).port, '127.0.0.1');
  after(() => { agent.createConnection = createConnection; });

  const PUBLIC = 'https://93.184.216.34';
  const to = (url: string) => `${PUBLIC}/to?${encodeURIComponent(url)}`;
  const status = async (url: string) => {
    BANNERS[1] = url;
    const w = (await call('POST', '/api/widgets', { name: 'Web', serverConfigId: 1, showBanners: true })).json;
    const data = await call('GET', `/api/widget/${w.token}/data`);
    assert.ok(!data.text.includes('93.184.216.34'), 'the address leaked');
    return (await fetch(`${base}/api/widget/${w.token}/banner/1`)).status;
  };
  assert.equal(await status(`${PUBLIC}/ok.png`), 200);
  assert.equal(await status(`${PUBLIC}/ok.png`), 200);
  assert.deepEqual(hits, ['/ok.png'], 'two widgets, one fetch');
  assert.equal(await status(to(`${PUBLIC}/after-redirect.png`)), 200);
  for (const path of ['/missing.png', '/big.png', '/bomb.png', '/page.png']) assert.equal(await status(PUBLIC + path), 404, path);

  hits.length = 0;
  for (const url of ['https://127.0.0.1/a.png', 'https://localhost/a.png', 'https://10.0.0.5/a.png', 'https://[::1]/a.png', 'https://169.254.169.254/a.png', 'http://93.184.216.34/a.png', 'https://']) {
    assert.equal(await status(url), 404, url);
  }
  assert.deepEqual([...hits], [], 'refused before any connection');
  for (const target of ['https://127.0.0.1/a.png', 'https://192.168.0.1/a.png', 'http://93.184.216.34/a.png']) assert.equal(await status(to(target)), 404, target);
  assert.deepEqual(hits.map((h) => h.slice(0, 4)), ['/to?', '/to?', '/to?'], 'no redirect was followed');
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