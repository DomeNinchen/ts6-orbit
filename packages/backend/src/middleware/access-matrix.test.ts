import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import express from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';

/**
 * The whole access matrix of the API: every route of the real app, called as every role, through
 * the real middleware chain (login check, change log, server access, the mount gates and every
 * role check inside the routers). Only the last handler of each route is swapped for a stub that
 * answers 299, so "reached the handler" (= allowed) is told apart from a refusal without touching
 * TeamSpeak, and the database is a stand-in that knows the test users and one server grant.
 *
 * The result must equal access-matrix.snapshot.json. A route that is new, gone, or answers
 * differently for any role fails the test - so no route can appear without someone deciding (and
 * the reviewer seeing in the snapshot diff) who may call it. To accept an intended change, run the
 * test with ACCESS_MATRIX_UPDATE=1 and review the snapshot diff.
 */

const SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'access-matrix.snapshot.json');
const ROLES = ['admin', 'viewer', 'bot-operator', 'music-operator', 'server-admin', 'moderator'] as const;
const GRANTED_CONFIG = 1;
const FOREIGN_CONFIG = 2;
const REACHED = 299;

// --- Build the real app, capturing every top-level mount -----------------------------------------
const appProto = express.application as any;
const originalUse = appProto.use;
const mounts: { path: string; handle: any }[] = [];
appProto.use = function (...args: any[]) {
  const p = typeof args[0] === 'string' ? args[0] : '/';
  for (const handle of typeof args[0] === 'string' ? args.slice(1) : args) mounts.push({ path: p, handle });
  return originalUse.apply(this, args);
};
// A router mounted inside another router (clients -> /database, ...) keeps no readable mount path,
// so the paths are recorded as the routers are built, while the app module is imported.
const routerProto = (express.Router as any).prototype;
const originalRouterUse = routerProto.use;
const nestedPath = new Map<any, string>();
routerProto.use = function (...args: any[]) {
  if (typeof args[0] === 'string') for (const h of args.slice(1)) nestedPath.set(h, args[0]);
  return originalRouterUse.apply(this, args);
};
// Nothing may land in /data/music, the default of MUSIC_DIR. It is read at import, so the import comes after this.
let tempMusicDir: string | null = null;
if (!process.env.MUSIC_DIR) {
  tempMusicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-access-matrix-'));
  process.env.MUSIC_DIR = tempMusicDir;
}
const { createApp } = await import('../app.js');
let app: express.Express;
try {
  app = createApp();
} finally {
  appProto.use = originalUse;
  routerProto.use = originalRouterUse;
}

// --- Collect the routes and stub their handlers --------------------------------------------------
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const routes: { method: string; path: string }[] = [];
const isRouter = (h: any) => typeof h === 'function' && Array.isArray(h.stack);
const seenRouters = new Set<any>();
function collect(router: any, prefix: string): void {
  if (seenRouters.has(router)) return;
  seenRouters.add(router);
  for (const layer of router.stack) {
    if (isRouter(layer.handle)) {
      const sub = nestedPath.get(layer.handle);
      assert.ok(sub !== undefined, `a nested router under ${prefix} has no recorded mount path`);
      collect(layer.handle, `${prefix}${sub}`);
      continue;
    }
    if (!layer.route) continue;
    // A route this collector cannot model (array or pattern path, `.all()`, only other methods) is skipped
    // here - but never under the portal, where the deny test below must see every route.
    const modelled = typeof layer.route.path === 'string' && !layer.route.methods?._all && METHODS.some((x) => layer.route.methods?.[x]);
    if (!modelled) {
      assert.ok(!prefix.startsWith('/api/portal'), `a portal route under ${prefix} the access test cannot model (use a plain path and get/post/put/patch/delete)`);
      continue;
    }
    const stack = layer.route.stack;
    stack[stack.length - 1].handle = (_req: any, res: any) => res.status(REACHED).end();
    const full = `${prefix}${layer.route.path === '/' ? '' : layer.route.path}`;
    for (const method of METHODS.filter((x) => layer.route.methods?.[x])) routes.push({ method: method.toUpperCase(), path: full });
  }
}
for (const m of mounts) if (isRouter(m.handle)) collect(m.handle, m.path);

// --- A database stand-in: users 1-6 have the six roles, each granted every virtual server of
// connection 1 only; user 99 is a server admin granted only virtual server 2 of connection 1 ---
const RESTRICTED_USER = 99;
// Users from 100 on hold whatever role a test below gives them (custom or changed roles).
const extraRoles = new Map<number, string>();
const roleOfUser = (id: number) => (id === RESTRICTED_USER ? 'server-admin' : extraRoles.get(id) ?? ROLES[id - 1]);
const model = (name: string) => new Proxy({}, {
  get: (_t, op: string) => async (args: any) => {
    if (name === 'user' && op === 'findUnique') return roleOfUser(args.where.id) ? { enabled: true, role: roleOfUser(args.where.id) } : null;
    if (name === 'userServerAccess' && op === 'findUnique') {
      const w = args.where.userId_serverConfigId;
      if (!w || w.serverConfigId !== GRANTED_CONFIG) return null;
      return w.userId === RESTRICTED_USER
        ? { id: 2, ...w, allVirtualServers: false, virtualServers: [{ sid: 2 }] }
        : { id: 1, ...w, allVirtualServers: true, virtualServers: [] };
    }
    // The music bot / playlist with id 3 (what concrete() fills in) belongs to the granted connection,
    // on voice port 9987 = virtual server 1 (see the connection pool stand-in below).
    if (name === 'musicBot' && op === 'findUnique') return { id: 3, serverConfigId: GRANTED_CONFIG, voicePort: 9987 };
    if (name === 'playlist' && op === 'findUnique') return { id: 3, musicBotId: 3 };
    // Portal identities: 1 on virtual server 1 (portal on), 2 on virtual server 2 (portal off).
    if (name === 'portalUser' && op === 'findUnique' && [1, 2].includes(args.where.id)) return { id: args.where.id, serverConfigId: GRANTED_CONFIG, sid: args.where.id };
    if (name === 'portalSettings' && op === 'findUnique' && args.where.serverConfigId_sid?.sid === 1) return { settings: JSON.stringify({ enabled: true }) };
    // A bulk ban (clients.ban) to take back, run by the server admin: only that user and the admin may.
    if (name === 'bulkUndo' && op === 'findFirst') {
      return { id: 3, action: 'ban', userId: args.where.sid === 2 ? RESTRICTED_USER : ROLES.indexOf('server-admin') + 1 };
    }
    if (op === 'findMany') return [];
    if (op === 'count') return 0;
    if (op === 'create' || op === 'update' || op === 'upsert') return { id: 1 };
    if (op === 'createMany' || op === 'updateMany' || op === 'deleteMany') return { count: 0 };
    return null;
  },
});
app.locals.prisma = new Proxy({}, { get: (_t, name: string) => (name === 'then' ? undefined : model(name)) });
// The only TeamSpeak call that runs in front of a stubbed handler: the server list that tells a
// music bot's virtual server from its voice port.
app.locals.connectionPool = {
  tryGetClient: () => ({ execute: async () => [{ virtualserver_id: 1, virtualserver_port: 9987 }, { virtualserver_id: 2, virtualserver_port: 9988 }] }),
};

const server = app.listen(0);
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => {
  server.close();
  if (tempMusicDir) fs.rmSync(tempMusicDir, { recursive: true, force: true });
});
const tokens = ROLES.map((role, i) => jwt.sign({ id: i + 1, username: role, role }, config.jwtSecret, { algorithm: 'HS256' }));
// A self-service portal sign-in whose portal user id equals the admin's user id (1): it must still reach nothing.
const { signPortalAccess } = await import('../utils/portal-auth.js');
const portalToken = signPortalAccess({ id: 1, serverConfigId: GRANTED_CONFIG, sid: 1 });

/** Fills the path parameters: the server connection under test, virtual server 1, '3' for any other id. */
function concrete(p: string, configId: number): string {
  return p.replace(/:configId/g, String(configId)).replace(/\*\w+/g, 'x').replace(/:\w+/g, (n) => (n === ':sid' ? '1' : '3'));
}
async function call(method: string, url: string, token: string): Promise<string> {
  const res = await fetch(base + url, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
  await res.arrayBuffer();
  return res.status === REACHED ? 'ok' : String(res.status);
}

async function buildMatrix(): Promise<Record<string, Record<string, string>>> {
  const matrix: Record<string, Record<string, string>> = {};
  for (const r of routes) {
    // Unauthenticated public routes are not this test's business.
    if (!r.path.startsWith('/api/') || /^\/api\/(setup|public-config|widget|file-downloads|backup-downloads|auth|portal)(\/|$)/.test(r.path)) continue;
    const row: Record<string, string> = {};
    row.portal = await call(r.method, concrete(r.path, GRANTED_CONFIG), portalToken);
    for (let i = 0; i < ROLES.length; i++) {
      row[ROLES[i]] = await call(r.method, concrete(r.path, GRANTED_CONFIG), tokens[i]);
      if (r.path.includes(':configId')) row[`${ROLES[i]} (no grant)`] = await call(r.method, concrete(r.path, FOREIGN_CONFIG), tokens[i]);
    }
    matrix[`${r.method} ${r.path}`] = row;
  }
  return matrix;
}

const matrix = await buildMatrix();

test('the access matrix equals the reviewed snapshot', () => {
  if (process.env.ACCESS_MATRIX_UPDATE === '1') {
    fs.writeFileSync(SNAPSHOT, JSON.stringify(matrix, null, 2) + '\n');
    return;
  }
  const expected = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
  const diffs: string[] = [];
  for (const key of new Set([...Object.keys(expected), ...Object.keys(matrix)])) {
    if (!(key in expected)) diffs.push(`new route ${key}: ${JSON.stringify(matrix[key])}`);
    else if (!(key in matrix)) diffs.push(`route gone ${key}`);
    else if (JSON.stringify(expected[key]) !== JSON.stringify(matrix[key])) diffs.push(`${key}: expected ${JSON.stringify(expected[key])}, got ${JSON.stringify(matrix[key])}`);
  }
  assert.equal(diffs.length, 0, `Access matrix changed (rerun with ACCESS_MATRIX_UPDATE=1 if intended):\n${diffs.join('\n')}`);
});

test('the matrix found the routes it is meant to guard', () => {
  assert.ok(Object.keys(matrix).length > 150, `only ${Object.keys(matrix).length} routes found - did the router layout change?`);
  assert.equal(matrix['POST /api/servers/:configId/vs/:sid/clients/:clid/kick']?.admin, 'ok');
});

test('a portal sign-in is refused on every route of the admin API', () => {
  const reached = Object.entries(matrix).filter(([, row]) => row.portal !== '401').map(([key, row]) => `${key}: ${row.portal}`);
  assert.deepEqual(reached, []);
});

test('the portal routes take only portal sign-ins, for a virtual server whose portal is on', async () => {
  assert.equal(await call('GET', '/api/portal/me', portalToken), 'ok', 'positive control');
  for (const t of tokens) assert.equal(await call('GET', '/api/portal/me', t), '401', 'an admin-interface token');
  // The token names virtual server 2, its identity lives on 1: refused.
  assert.equal(await call('GET', '/api/portal/me', signPortalAccess({ id: 1, serverConfigId: GRANTED_CONFIG, sid: 2 })), '401');
  assert.equal(await call('GET', '/api/portal/me', signPortalAccess({ id: 1, serverConfigId: FOREIGN_CONFIG, sid: 1 })), '401');
  // Identity 2 is on virtual server 2, where the portal is off.
  assert.equal(await call('GET', '/api/portal/me', signPortalAccess({ id: 2, serverConfigId: GRANTED_CONFIG, sid: 2 })), '404');
  // An unlinked (unknown) identity.
  assert.equal(await call('GET', '/api/portal/me', signPortalAccess({ id: 5, serverConfigId: GRANTED_CONFIG, sid: 1 })), '401');
});

/** The same request with no Authorization header at all. */
async function callBare(method: string, url: string): Promise<string> {
  const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
  await res.arrayBuffer();
  return res.status === REACHED ? 'ok' : String(res.status);
}

// The only portal routes a visitor reaches without a portal sign-in (stage 2, his decision 3: every
// other portal route, today and from later portal functions, sits behind portalAuth).
const PORTAL_SIGN_IN_ROUTES = new Set([
  'GET /api/portal/servers',
  'POST /api/portal/login/request',
  'POST /api/portal/login/verify',
  'POST /api/portal/auth/refresh',
  'POST /api/portal/auth/logout',
]);

test('every portal route other than the sign-in ones refuses a request without a portal sign-in', async () => {
  const portalRoutes = routes.filter((r) => r.path.startsWith('/api/portal/'));
  const keys = portalRoutes.map((r) => `${r.method} ${r.path}`);
  assert.ok(keys.includes('GET /api/portal/me'), 'positive control: the profile route was found');
  assert.deepEqual([...PORTAL_SIGN_IN_ROUTES].filter((k) => !keys.includes(k)), [], 'the sign-in list names routes that exist');
  const open: string[] = [];
  for (const r of portalRoutes) {
    const key = `${r.method} ${r.path}`;
    if (PORTAL_SIGN_IN_ROUTES.has(key)) continue;
    const url = concrete(r.path, GRANTED_CONFIG);
    if (await callBare(r.method, url) !== '401') open.push(`${key} without a token`);
    for (let i = 0; i < ROLES.length; i++) {
      if (await call(r.method, url, tokens[i]) !== '401') open.push(`${key} as ${ROLES[i]} of the admin interface`);
    }
    // A portal function's route also sits behind its rights check: the stand-in settings switch no
    // function on, so a signed-in identity must get 404 - reaching the handler means the check is missing.
    if (key !== 'GET /api/portal/me' && await call(r.method, url, portalToken) !== '404') open.push(`${key} without requirePortalFeature`);
  }
  assert.deepEqual(open, []);
});

test('a TeamSpeak error anywhere under /api/portal reaches the visitor as a plain 503 (app.ts wiring)', async () => {
  const { portalRoutes } = await import('../routes/portal.routes.js');
  const { TSApiError } = await import('./error-handler.js');
  // Added to the real router after the app was built, the way a later function's route sits in it.
  portalRoutes.get('/__probe-ts-error', (_req, _res, next) => next(new TSApiError(-1, 'connect ECONNREFUSED 10.9.8.7:10080', undefined, 'ECONNREFUSED')));
  portalRoutes.get('/__probe-other-error', (_req, _res, next) => next(new Error('not a TeamSpeak error')));
  const res = await fetch(`${base}/api/portal/__probe-ts-error`);
  const text = await res.text();
  assert.equal(res.status, 503, text);
  for (const secret of ['10.9.8.7', 'ECONNREFUSED', '10080']) assert.ok(!text.includes(secret), `${secret} in ${text}`);
  // Positive control: other errors still reach the normal handler.
  assert.equal((await fetch(`${base}/api/portal/__probe-other-error`)).status, 500);
});

test('portal sign-in steps and token refreshes are limited per address, each on its own', async () => {
  const { PORTAL_SIGN_IN_LIMIT, PORTAL_REFRESH_LIMIT } = await import('../app.js');
  assert.ok(PORTAL_REFRESH_LIMIT > PORTAL_SIGN_IN_LIMIT);
  const statuses = async (url: string, n: number) => {
    const out: string[] = [];
    for (let i = 0; i < n; i++) out.push(await callBare('POST', url));
    return out;
  };
  // Many refreshes from one address (signed-in users behind one network) pass the sign-in limit...
  const refreshes = await statuses('/api/portal/auth/refresh', PORTAL_SIGN_IN_LIMIT + 5);
  assert.deepEqual(refreshes.filter((s) => s !== 'ok'), [], 'refreshes past the sign-in limit');
  // ...and leave every sign-in attempt there; the attempt after the limit is refused.
  const signIns = await statuses('/api/portal/login/request', PORTAL_SIGN_IN_LIMIT + 1);
  assert.deepEqual(signIns.slice(0, PORTAL_SIGN_IN_LIMIT).filter((s) => s !== 'ok'), []);
  assert.equal(signIns[PORTAL_SIGN_IN_LIMIT], '429');
  assert.equal(await callBare('POST', '/api/portal/login/verify'), '429', 'request and verify share the sign-in limit');
  // The refresh limit ends refreshes on its own.
  const rest = await statuses('/api/portal/auth/refresh', PORTAL_REFRESH_LIMIT - (PORTAL_SIGN_IN_LIMIT + 5) + 1);
  assert.deepEqual(rest.slice(0, -1).filter((s) => s !== 'ok'), []);
  assert.equal(rest.at(-1), '429');
});

// Independent of the snapshot: areas no permission can open, whatever the role templates say.
const ADMIN_ONLY = [
  /^\/api\/servers\/:configId\/(console|instance)(\/|$)/,
  /^\/api\/servers\/:configId\/vs\/:sid\/(logs|statistics)(\/|$)/,
  /^\/api\/servers\/:configId\/virtual-servers(\/:sid)?(\/(start|stop|snapshot|snapshot\/deploy|permission-reset))?$/,
  /^\/api\/servers\/:configId\/vs\/:sid\/permissions\/automatic-groups\//,
  /^\/api\/servers\/:configId\/(identity|test|bot-identity)$/,
  /^\/api\/servers\/message$/,
  /^\/api\/(users|roles|backups|change-log|connection-journal)(\/|$)/,
  /^\/api\/settings\/(?!webgui-theme$|webgui-base-theme$|webgui-design$)/,
];
const isAdminOnly = (method: string, p: string) =>
  ADMIN_ONLY.some((re) => re.test(p))
  && !(method === 'GET' && p === '/api/servers/:configId/virtual-servers') // the list (server.view)
  && !(method === 'PUT' && p === '/api/servers/:configId/virtual-servers/:sid'); // settings (vserver.edit)

test('no non-admin role reaches an admin-only area', () => {
  const leaks = Object.entries(matrix).flatMap(([key, row]) => {
    const [method, p] = key.split(' ');
    if (!isAdminOnly(method, p) && !(method !== 'GET' && /^\/api\/servers(\/:configId)?$/.test(p))) return [];
    return Object.entries(row).filter(([who, status]) => !who.startsWith('admin') && status === 'ok').map(([who]) => `${key} as ${who}`);
  });
  assert.deepEqual(leaks, []);
  assert.ok(isAdminOnly('POST', '/api/servers/:configId/console/execute'), 'the admin-only patterns no longer match the console');
});

test('no non-admin role reaches a route on virtual server 0 (the instance) or a malformed sid', async () => {
  const leaks: string[] = [];
  for (const r of routes.filter((x) => x.path.includes('/vs/:sid'))) {
    for (const sid of ['0', '00', '1a', '-1']) {
      const url = concrete(r.path, GRANTED_CONFIG).replace('/vs/1/', `/vs/${sid}/`).replace(/\/vs\/1$/, `/vs/${sid}`);
      for (let i = 1; i < ROLES.length; i++) {
        if (await call(r.method, url, tokens[i]) === 'ok') leaks.push(`${r.method} ${url} as ${ROLES[i]}`);
      }
    }
  }
  assert.deepEqual(leaks, []);
});

test('a grant limited to one virtual server reaches exactly that one', async () => {
  const restricted = jwt.sign({ id: RESTRICTED_USER, username: 'restricted', role: 'server-admin' }, config.jwtSecret, { algorithm: 'HS256' });
  const leaks: string[] = [];
  const blocked: string[] = [];
  const sidRoutes = routes.filter((r) => /\/vs\/:sid|virtual-servers\/:sid/.test(r.path));
  assert.ok(sidRoutes.length > 100, `only ${sidRoutes.length} routes with a virtual server found`);
  for (const r of sidRoutes) {
    const url = (sid: string) => concrete(r.path, GRANTED_CONFIG).replace(/\/(vs|virtual-servers)\/1(\/|$)/, `/$1/${sid}$2`);
    // Virtual server 1 is not covered: nothing may answer.
    if (await call(r.method, url('1'), restricted) === 'ok') leaks.push(`${r.method} ${r.path}`);
    // Virtual server 2 is: the same as an unrestricted server admin on the route.
    const expected = matrix[`${r.method} ${r.path}`]?.['server-admin'];
    if (await call(r.method, url('2'), restricted) !== expected) blocked.push(`${r.method} ${r.path} (expected ${expected})`);
  }
  assert.deepEqual(leaks, [], 'reachable on a virtual server the grant does not cover');
  assert.deepEqual(blocked, [], 'answered differently on the covered virtual server');
  // A music bot belongs to the virtual server of its voice port (9987 = 1, not covered).
  assert.equal(await call('GET', '/api/music-bots/3', restricted), '403');
  assert.equal(await call('GET', '/api/music-bots/3', tokens[ROLES.indexOf('server-admin')]), 'ok');
});

test('no route answers a non-admin on a server connection without a grant', () => {
  const leaks = Object.entries(matrix).flatMap(([key, row]) =>
    Object.entries(row).filter(([who, status]) => who.endsWith('(no grant)') && !who.startsWith('admin') && status === 'ok').map(([who]) => `${key} as ${who}`));
  assert.deepEqual(leaks, []);
});

// --- Roles the admin set up (utils/role-table.ts) ------------------------------------------------
const { loadRoleTable } = await import('../utils/role-table.js');
const { ESCALATING_PERMISSIONS, ROLE_PERMISSIONS, USER_PERMISSIONS } = await import('@ts6/common');

/** Loads the role table the way the backend does at start, from these rows. */
const setUpRoles = (overrides: { role: string; permissions: string[] }[], customs: { id: number; permissions: string[] }[]) =>
  loadRoleTable({
    rolePermissionOverride: { findMany: async () => overrides.map((o) => ({ role: o.role, permissions: JSON.stringify(o.permissions) })) },
    customRole: { findMany: async () => customs.map((c) => ({ id: c.id, name: `role ${c.id}`, permissions: JSON.stringify(c.permissions) })) },
  } as any);

/** Every matrix route as this user (with and without a grant), keyed like the matrix columns. */
async function columnOf(userId: number, role: string): Promise<Record<string, string>> {
  extraRoles.set(userId, role);
  const token = jwt.sign({ id: userId, username: `u${userId}`, role }, config.jwtSecret, { algorithm: 'HS256' });
  const column: Record<string, string> = {};
  for (const key of Object.keys(matrix)) {
    const [method, p] = key.split(' ');
    column[key] = await call(method, concrete(p, GRANTED_CONFIG), token);
    if (p.includes(':configId')) column[`${key} (no grant)`] = await call(method, concrete(p, FOREIGN_CONFIG), token);
  }
  return column;
}
const fixedColumn = (role: string) => Object.fromEntries(Object.entries(matrix).flatMap(([key, row]) =>
  [[key, row[role]], ...(`${role} (no grant)` in row ? [[`${key} (no grant)`, row[`${role} (no grant)`]]] : [])]));
const differences = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys(a).filter((k) => a[k] !== b[k]).map((k) => `${k}: ${a[k]} vs ${b[k]}`);

test('a custom role reaches exactly what a fixed role with the same permissions reaches', async () => {
  await setUpRoles([], [{ id: 7, permissions: [...ROLE_PERMISSIONS.moderator] }]);
  const custom = await columnOf(100, 'custom:7');
  assert.deepEqual(differences(custom, fixedColumn('moderator')), []);
  // positive control: the role reaches something, and a role with other permissions differs
  assert.ok(Object.values(custom).includes('ok'));
  assert.notDeepEqual(differences(custom, fixedColumn('music-operator')), []);
});

test('a custom role never gains an escalating permission, even when stored with one', async () => {
  const allowed = USER_PERMISSIONS.filter((p) => !ESCALATING_PERMISSIONS.includes(p));
  // The same permissions on a changed fixed role (which may hold any) are the yardstick.
  await setUpRoles([{ role: 'viewer', permissions: allowed }], [{ id: 8, permissions: [...USER_PERMISSIONS] }]);
  const custom = await columnOf(101, 'custom:8');
  const yardstick = await columnOf(102, 'viewer');
  assert.deepEqual(differences(custom, yardstick), []);
  // positive control: with the escalating permissions, a fixed role reaches more
  await setUpRoles([{ role: 'viewer', permissions: [...USER_PERMISSIONS] }], []);
  assert.notDeepEqual(differences(await columnOf(102, 'viewer'), yardstick), []);
});

test('the secrets of bot flows: a custom role never reaches them, a fixed role only once the admin gives it the right', async () => {
  const routes = ['GET', 'POST'].map((m) => `${m} /api/servers/:configId/vs/:sid/bot-secrets`);
  await setUpRoles([{ role: 'bot-operator', permissions: [...ROLE_PERMISSIONS['bot-operator'], 'secrets.manage'] }], [{ id: 9, permissions: [...USER_PERMISSIONS] }]);
  const custom = await columnOf(103, 'custom:9');
  const given = await columnOf(104, 'bot-operator');
  for (const r of routes) {
    assert.equal(custom[r], '403', `${r} reached by a custom role`);
    assert.notEqual(given[r], '403', `${r} refused although the fixed role has secrets.manage`);
  }
  await setUpRoles([], []);
  const plain = await columnOf(104, 'bot-operator');
  for (const r of routes) assert.equal(plain[r], '403', `${r} reached by a default bot operator`);
});

test('embed widgets and public pages (#555): no default role but the admin, any role once given widgets.manage', async () => {
  const routes = Object.keys(matrix).filter((key) => key.split(' ')[1].startsWith('/api/widgets'));
  assert.ok(routes.length >= 6);
  for (const role of ROLES.filter((r) => r !== 'admin')) {
    for (const r of routes) assert.equal(matrix[r][role], '403', `${r} reached by a default ${role}`);
  }
  await setUpRoles([{ role: 'viewer', permissions: [...ROLE_PERMISSIONS.viewer, 'widgets.manage'] }], [{ id: 9, permissions: ['widgets.manage'] }]);
  const fixed = await columnOf(103, 'viewer');
  const custom = await columnOf(104, 'custom:9');
  for (const r of routes) {
    assert.notEqual(fixed[r], '403', `${r} refused although the fixed role has widgets.manage`);
    assert.notEqual(custom[r], '403', `${r} refused although the custom role has widgets.manage`);
  }
  await setUpRoles([], []);
});

test('a changed fixed role answers like its new permissions, and a reset brings the defaults back', async () => {
  await setUpRoles([{ role: 'viewer', permissions: [...ROLE_PERMISSIONS.moderator] }], []);
  assert.deepEqual(differences(await columnOf(103, 'viewer'), fixedColumn('moderator')), []);
  await setUpRoles([], []);
  assert.deepEqual(differences(await columnOf(103, 'viewer'), fixedColumn('viewer')), []);
});

test('a custom role that does not exist (or no longer) reaches nothing an empty role cannot', async () => {
  await setUpRoles([], [{ id: 9, permissions: [] }]);
  const empty = await columnOf(104, 'custom:9');
  for (const role of ['custom:10', 'custom:09', 'Admin', 'constructor', '__proto__']) {
    assert.deepEqual(differences(await columnOf(105, role), empty), [], role);
  }
  // an empty role reaches nothing the viewer (the smallest fixed role) cannot
  const viewer = fixedColumn('viewer');
  assert.deepEqual(Object.entries(empty).filter(([k, v]) => v === 'ok' && viewer[k] !== 'ok'), []);
  assert.ok(Object.values(viewer).filter((v) => v === 'ok').length > Object.values(empty).filter((v) => v === 'ok').length);
});
