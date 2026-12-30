import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '../generated/prisma/client.js';
import { flowSecretUsage, flowToTemplate, normalizeSecretHost, renameFlowSecrets, MASKED_VALUE } from '@ts6/common';
import { FlowRunner } from '../bot-engine/flow-runner.js';
import { ExecutionContext } from '../bot-engine/context.js';
import { FlowTestTrace } from '../bot-engine/flow-test-trace.js';
import { botSecretRoutes } from '../routes/bot-secrets.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import { encrypt } from './crypto.js';
import { loadSecrets, maskValues } from './bot-secrets.js';
import { checkBackup, createBackup } from './backups.js';
import { migrationNames } from '../db-migrate.js';

const SECRET = 'sk-vault-7Q2w9Zr4Lm';
const httpNode = (id: string, config: Record<string, unknown>) => ({ id, type: 'action_httpRequest', label: id, config, x: 0, y: 0 });

// --- Where a flow may name a secret -----------------------------------------------------------

test('a secret may stand in the address, header values and body of HTTP Request and Webhook nodes only', () => {
  const ok = flowSecretUsage({ nodes: [
    httpNode('h', { url: 'https://api.example.com/x?key={{secret.api}}', headers: { Authorization: 'Bearer {{ secret.token }}' }, headersRaw: '{"Authorization":"Bearer {{ secret.token }}"}', body: '{"k":"{{secret.api}}"}' }),
    { id: 'w', type: 'action_webhook', config: { url: '{{secret.discord_url}}' } },
    { id: 'e', type: 'action', data: { actionType: 'httpRequest', url: 'https://a.example/{{secret.engine}}' } },
  ], edges: [] });
  assert.deepEqual(ok, { names: ['api', 'discord_url', 'engine', 'token'], forbidden: [] });

  const bad = flowSecretUsage({ nodes: [
    { id: 'm', type: 'action_sendMessage', config: { message: 'key: {{secret.api}}' } },
    { id: 'c', type: 'action_channelEdit', config: { channel_name: '{{secret.api}}' } },
    { id: 'l', type: 'log', config: { message: '{{secret.api}}' } },
    { id: 'v', type: 'variable', config: { value: '{{secret.api}}' } },
    httpNode('n', { headers: { '{{secret.api}}': 'x' }, storeAs: '{{secret.api}}' }),
    httpNode('f', { url: 'https://a.example/{{secret.api|upper}}', body: '{{secret.}}' }),
    { ...httpNode('lbl', {}), label: 'shows {{secret.api}}' },
  ], edges: [] });
  assert.deepEqual(bad.names, []);
  assert.deepEqual(bad.forbidden.map((f) => `${f.node}:${f.field}`).sort(),
    ['c:channel_name', 'f:body', 'f:url', 'l:message', 'lbl:label', 'm:message', 'n:headers.{{secret.api}} (name)', 'n:storeAs', 'v:value']);
});

test('an import assignment renames references, other placeholders stay', () => {
  const flow = { nodes: [httpNode('h', { url: 'https://x.example/{{secret.a}}?{{event.clid}}', headers: { A: '{{secret.b}}' } })] };
  const out = renameFlowSecrets(flow, { a: 'mine' });
  assert.equal(out.nodes[0].config.url, 'https://x.example/{{secret.mine}}?{{event.clid}}');
  assert.equal((out.nodes[0].config.headers as Record<string, string>).A, '{{secret.b}}');
});

test('export keeps vault references and still empties literal credentials', () => {
  const flow = { nodes: [
    httpNode('r', { url: 'https://discord.com/api/webhooks/1/{{secret.dc}}?key={{secret.k}}', headers: { Authorization: 'Bearer {{secret.t}}', 'X-Other': `${SECRET}` }, headersRaw: '{"Authorization":"Bearer {{secret.t}}"}', body: '{"apiKey":"{{secret.k}}"}' }),
    httpNode('l', { url: `https://x.example/?key=${SECRET}`, headers: { Authorization: `Bearer {{secret.t}} ${SECRET}` } }),
  ], edges: [] };
  const { template } = flowToTemplate(flow, { name: 'Vault' });
  const text = JSON.stringify(template);
  assert.ok(!text.includes(SECRET), 'a literal credential leaked');
  const r = template.flow.nodes.find((n) => n.id === 'r')!.config;
  assert.equal(r.url, 'https://discord.com/api/webhooks/1/{{secret.dc}}?key={{secret.k}}');
  assert.equal((r.headers as Record<string, string>).Authorization, 'Bearer {{secret.t}}');
  assert.equal(JSON.parse(r.body as string).apiKey, '{{secret.k}}');
  assert.equal(r.headersRaw, '{"Authorization":"Bearer {{secret.t}}"}');
  assert.deepEqual(template.secrets.map((s) => `${s.node}:${s.field}`).sort(), ['l:headers.Authorization', 'l:url', 'r:headers.X-Other']);
});

test('export keeps a header value of a reference and a scheme word, whatever the spaces', () => {
  const kept = (value: string) => {
    const { template } = flowToTemplate({ nodes: [httpNode('h', { url: 'https://x.example/', headers: { 'X-Key': value } })], edges: [] }, { name: 'Vault' });
    return (template.flow.nodes[0].config.headers as Record<string, string>)['X-Key'] === value;
  };
  for (const value of ['{{secret.t}}', ' {{secret.t}} ', 'bot{{secret.t}}', 'TOKEN  {{secret.t}}', '\nBearer\n{{secret.t}}\n', '{{secret.t}} basic ', '{{secret.a}}{{secret.b}}']) assert.equal(kept(value), true, value);
  for (const value of ['bearer bot {{secret.t}}', 'bearerbot {{secret.t}}', 'basic x {{secret.t}}', 'x{{secret.t}}']) assert.equal(kept(value), false, value);
  const t0 = performance.now();
  assert.equal(kept(`{{secret.t}}${' '.repeat(200_000)}x`), false);
  assert.ok(performance.now() - t0 < 1000);
});

test('the host of an allowed-hosts entry', () => {
  const cases: Record<string, string | null> = {
    'discord.com': 'discord.com', ' https://Discord.com/api?x#y ': 'discord.com', 'discord.com:443': 'discord.com', 'discord.com.': 'discord.com', 'discord.com./x': 'discord.com', 'a#b': 'a',
    '': null, '://x': null, 'ftp://u@h': null, 'a b': null, '#x': null, '.': null, 'a..b': null, 'a\nb': null, 'a\nb:c': null, 'http://\nfoo': null,
  };
  for (const [entry, host] of Object.entries(cases)) assert.equal(normalizeSecretHost(entry), host, JSON.stringify(entry));
  const t0 = performance.now();
  assert.equal(normalizeSecretHost(`a${'/'.repeat(200_000)}\nb`), null);
  assert.ok(performance.now() - t0 < 1000);
});

test('masking replaces every value, longest first, and leaves very short ones alone', () => {
  assert.equal(maskValues(`a ${SECRET} b ${SECRET}x`, [SECRET]), `a ${MASKED_VALUE} b ${MASKED_VALUE}x`);
  assert.equal(maskValues('abcdefgh abcd', ['abcd', 'abcdefgh']), `${MASKED_VALUE} ${MASKED_VALUE}`);
  assert.equal(maskValues('a 1 b', ['1']), 'a 1 b');
});

// --- Sending ---------------------------------------------------------------------------------

type Row = { name: string; value: string; allowedHosts: string };

/** A runner whose HTTP nodes reach a local listener (the SSRF rules would refuse 127.0.0.1), with secrets and log rows in memory. */
function harness(rows: Row[]) {
  const logs: string[] = [];
  const prisma = {
    botSecret: { findMany: async ({ where }: any) => rows.filter((r) => where.name.in.includes(r.name)) },
    botExecutionLog: { create: async ({ data }: any) => { logs.push(data.message); } },
  } as any;
  const runner = new FlowRunner(prisma, {} as any, {} as any) as any;
  runner.ssrf = { validateUrl: async () => ({ valid: true }), axiosOptions: { proxy: false } };
  const ctx = (event: Record<string, string> = {}, trace?: FlowTestTrace) => new ExecutionContext(prisma, 1, 1, 1, 1, 'event', event, undefined, trace);
  return { runner, logs, ctx };
}

async function listener() {
  const got: Array<{ url: string; auth: string | undefined; body: string }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      got.push({ url: req.url ?? '', auth: req.headers.authorization, body });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ echoed: req.headers.authorization }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return { got, base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

test('positive control: a real request to a local listener carries the secret, the log never does', async () => {
  const l = await listener();
  try {
    const { runner, logs, ctx } = harness([{ name: 'api', value: encrypt(SECRET), allowedHosts: '127.0.0.1' }]);
    const c = ctx({ client_nickname: 'Bob' });
    await runner.executeHttpRequest({
      url: `${l.base}/hook?key={{secret.api}}`, method: 'POST',
      headers: { Authorization: 'Bearer {{secret.api}}', 'Content-Type': 'application/json' },
      body: '{"text":"hi {{event.client_nickname}}"}', storeAs: 'reply',
    }, c);
    assert.equal(l.got.length, 1);
    assert.equal(l.got[0].auth, `Bearer ${SECRET}`);
    assert.equal(l.got[0].url, `/hook?key=${SECRET}`);
    assert.deepEqual(JSON.parse(l.got[0].body), { text: 'hi Bob' });
    // The listener echoed it back; a Log node writing the response still shows no secret.
    const echoed = await c.resolveTemplate('{{temp.reply.echoed}}');
    assert.equal(echoed, `Bearer ${SECRET}`);
    await runner.log(c, null, 'info', `answer: ${echoed}`);
    assert.deepEqual(logs, [`answer: Bearer ${MASKED_VALUE}`]);
  } finally { await l.close(); }
});

test('a placeholder value cannot pull a secret into the request', async () => {
  const l = await listener();
  try {
    const { runner, ctx } = harness([{ name: 'api', value: encrypt(SECRET), allowedHosts: '127.0.0.1' }]);
    await runner.executeHttpRequest({ url: `${l.base}/x`, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name":"{{event.client_nickname}}"}' },
      ctx({ client_nickname: '{{secret.api}}' }));
    assert.equal(JSON.parse(l.got[0].body).name, '{{secret.api}}');
  } finally { await l.close(); }
});

test('a host the secret does not allow gets nothing; a missing secret fails the node', async () => {
  const l = await listener();
  try {
    const { runner, ctx } = harness([{ name: 'api', value: encrypt(SECRET), allowedHosts: 'discord.com' }]);
    await assert.rejects(runner.executeHttpRequest({ url: `${l.base}/x`, headers: { A: '{{secret.api}}' } }, ctx()),
      (err: Error) => /may not be sent to host 127\.0\.0\.1: it is allowed only for discord\.com/.test(err.message) && !err.message.includes(SECRET));
    await assert.rejects(runner.executeWebhook({ url: `${l.base}/x`, headers: { A: '{{secret.gone}}' } }, ctx()), /Secret "gone" does not exist/);
    assert.equal(l.got.length, 0, 'nothing was sent');
  } finally { await l.close(); }
});

test('a body that is no JSON fails without quoting it, and the log masks a secret', async () => {
  const { runner, logs, ctx } = harness([{ name: 'api', value: encrypt(SECRET), allowedHosts: '127.0.0.1' }]);
  const c = ctx();
  await assert.rejects(runner.executeHttpRequest({ url: 'http://127.0.0.1:9/x', method: 'POST', body: '{"k": {{secret.api}} }' }, c),
    (err: Error) => { assert.ok(!err.message.includes(SECRET.slice(0, 6)), err.message); assert.match(err.message, /not valid JSON/); return true; });
  await runner.log(c, null, 'error', `failed with ${SECRET}`);
  assert.ok(!logs.join('\n').includes(SECRET));
});

test('a test run shows *** and reads no value, also of a secret it cannot decrypt', async () => {
  const { runner, ctx } = harness([{ name: 'api', value: 'enc:00:00:00', allowedHosts: '127.0.0.1' }]);
  const trace = new FlowTestTrace();
  trace.begin({ id: 'h', type: 'action', data: { label: 'h' } } as any);
  await runner.executeHttpRequest({ url: 'http://127.0.0.1/x?key={{secret.api}}', headers: { Authorization: 'Bearer {{secret.api}}' }, body: '{"k":"{{secret.api}}"}' }, ctx({}, trace));
  const effect = trace.steps[0].effects[0] as any;
  assert.equal(effect.kind, 'http');
  assert.equal(effect.url, `http://127.0.0.1/x?key=${MASKED_VALUE}`);
  assert.equal(effect.headers.Authorization, MASKED_VALUE);
  assert.equal(effect.body, `{"k":"${MASKED_VALUE}"}`);
});

// --- Stored encrypted, through backup and restore -----------------------------------------------

function freshDatabase(file: string): void {
  const db = new DatabaseSync(file);
  const dir = path.resolve('prisma/migrations');
  db.exec('CREATE TABLE _prisma_migrations (migration_name TEXT, finished_at TEXT, rolled_back_at TEXT)');
  for (const m of migrationNames()) {
    db.exec(fs.readFileSync(path.join(dir, m, 'migration.sql'), 'utf8'));
    db.prepare("INSERT INTO _prisma_migrations VALUES (?, '2026-01-01', NULL)").run(m);
  }
  db.prepare("INSERT INTO TsServerConfig (id, name, host, webqueryPort, apiKey, updatedAt) VALUES (1, 'Test', '127.0.0.1', 10080, ?, '2026-01-01')").run(encrypt('k'));
  db.close();
}

test('a secret is stored encrypted, never answered, and still works from a backup with the same key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-vault-test-'));
  const dbFile = path.join(dir, 'ts6webui.db');
  const oldUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = `file:${dbFile}`;
  freshDatabase(dbFile);
  const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbFile}` }) });
  let server: http.Server | undefined;
  try {
    const app = express();
    app.use(express.json());
    app.locals.prisma = prisma;
    app.use((req, _res, next) => { (req as any).user = { id: 1, username: 'testadmin', role: 'admin' }; next(); });
    app.use('/s/:configId/vs/:sid/bot-secrets', botSecretRoutes);
    app.use(errorHandler);
    server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/s/1/vs/1/bot-secrets`;
    const send = (method: string, url: string, body?: unknown) =>
      fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

    assert.equal((await send('POST', base, { name: 'api', secret: SECRET, allowedHosts: [] })).status, 400, 'no host refused');
    assert.equal((await send('POST', base, { name: 'a b', secret: SECRET, allowedHosts: ['x.example'] })).status, 400, 'bad name refused');
    const created = await send('POST', base, { name: 'api', secret: SECRET, allowedHosts: ['https://Discord.com/api', 'discord.com'], description: 'Hook' });
    assert.equal(created.status, 201);
    assert.equal((await send('POST', base, { name: 'api', secret: 'other', allowedHosts: ['x.example'] })).status, 409);

    const listed = await (await send('GET', base)).text();
    assert.ok(!listed.includes(SECRET), 'the list answered the value');
    const [info] = JSON.parse(listed);
    assert.deepEqual({ name: info.name, hosts: info.allowedHosts, unreadable: info.unreadable, by: info.updatedBy, value: info.value },
      { name: 'api', hosts: ['discord.com'], unreadable: false, by: 'testadmin', value: undefined });

    const row = await prisma.botSecret.findFirstOrThrow({ where: { name: 'api' } });
    assert.ok(row.value.startsWith('enc:') && !row.value.includes(SECRET));
    assert.equal((await loadSecrets(prisma, 1, 1, ['api'])).get('api')?.value, SECRET);
    assert.equal((await loadSecrets(prisma, 1, 2, ['api'])).size, 0, 'another virtual server does not see it');
    await prisma.$disconnect();
    for (const f of fs.readdirSync(dir).filter((n) => n.startsWith('ts6webui.db'))) {
      assert.ok(!fs.readFileSync(path.join(dir, f)).includes(SECRET), `plain text in ${f}`);
    }

    const settings = new Map<string, string>();
    const fakeSettings = { appSetting: {
      findUnique: async ({ where }: any) => (settings.has(where.key) ? { key: where.key, value: settings.get(where.key)! } : null),
      upsert: async ({ where, create }: any) => { settings.set(where.key, create.value); },
    } } as any;
    const entry = await createBackup(fakeSettings, 'manual', 'testadmin', new Date('2026-12-08T10:00:00.000Z'));
    const backupFile = path.join(dir, 'backups', 'managed', entry.name);
    assert.ok(!fs.readFileSync(backupFile).includes(SECRET), 'plain text in the backup');
    const check = await checkBackup('manual', entry.name);
    assert.equal(check.ok, true, JSON.stringify(check));
    assert.equal(check.key.failed, 0);
    assert.ok(check.key.checked >= 2, 'the restore check reads the secret too');

    // Restored with the same key: the copy's secret decrypts and is sent as before.
    const restored = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${backupFile}` }) });
    try {
      assert.equal((await loadSecrets(restored, 1, 1, ['api'])).get('api')?.value, SECRET);
    } finally { await restored.$disconnect(); }
  } finally {
    if (server) await new Promise((r) => server!.close(r));
    await prisma.$disconnect();
    process.env.DATABASE_URL = oldUrl;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
