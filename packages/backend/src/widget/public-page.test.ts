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
const client = (clid: number, cid: number, nick: string, groups = '8') => ({
  clid: String(clid), cid: String(cid), client_type: '0', client_nickname: nick, client_away: '0', client_input_muted: '0',
  client_servergroups: groups, client_unique_identifier: `uid-${clid}=`, connection_client_ip: '203.0.113.9', client_version: '6.0.0',
});
const CLIENTS = [
  client(1, 1, 'InLobby', '8,9'), client(2, 3, 'InSub'), client(3, 4, 'InSecretChild'),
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
        id: nextId++, theme: 'dark', showChannelTree: true, showClients: true, hideEmptyChannels: false, maxChannelDepth: 5,
        displayMode: 'simple', publicPath: null, channelVisibility: 'all', visibleChannels: '[]', publicAddress: '', ...data,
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
    if (cmd === 'clientlist') return CLIENTS;
    if (cmd === 'servergrouplist') return GROUPS;
    return [];
  },
};

const app = express();
app.use(express.json());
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
    { publicAddress: 'host?port=1&cid=2' }, { publicAddress: 'ts3server://x' }, { theme: '__proto__' },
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
