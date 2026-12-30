// The real backend as a process of its own on a new, empty database: tests can stop or kill it and start it again.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SID, testServer } from './live-server.js';

const PORT = 3102;
const url = `http://127.0.0.1:${PORT}/api`;
const admin = { username: 'live-admin', password: 'Only-for-tests-1' };
const webhookSecret = 'only-for-tests';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, what: string, seconds = 30): Promise<T> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(25)) {
    const v = await read();
    if (ok(v)) return v;
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** A flow in the format of the editor: a trigger and the nodes one after another; an Approval goes on at 'approved'. */
export type Node = { type: string; label: string; config: Record<string, unknown> };
export const onWebhook = (webhookPath: string): Node => ({ type: 'trigger_webhook', label: 'Webhook', config: { path: webhookPath, secret: webhookSecret } });
export const message = (clid: number, text: string, config: object = {}): Node => ({ type: 'action_message', label: text, config: { targetMode: 'client', target: String(clid), message: text, ...config } });
const flowData = (nodes: Node[]) => ({
  nodes: nodes.map((n, i) => ({ ...n, id: `n${i}`, x: i * 200, y: 0 })),
  edges: nodes.slice(1).map((_, i) => ({ id: `e${i}`, source: `n${i}`, sourcePort: nodes[i].type === 'approval' ? 'approved' : 'out', target: `n${i + 1}`, targetPort: 'in' })),
});

export async function startBackend() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-backend-'));
  const file = path.join(dir, 'test.db');
  const env = { ...process.env, DATABASE_URL: `file:${file}`, MUSIC_DIR: path.join(dir, 'music'), VIDEO_DIR: path.join(dir, 'video'), JWT_SECRET: 'only-for-the-live-tests-0123456789', PORT: String(PORT) };

  let child: ChildProcess | undefined;
  let output = '';
  const start = async () => {
    if (await fetch(`${url}/ready`).catch(() => null)) throw new Error(`Another backend already answers on port ${PORT}`);
    // node itself, not a wrapper around it: the signal has to hit the backend.
    const started = child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [started.stdout!, started.stderr!]) stream.on('data', (d) => { output = (output + d).slice(-20_000); });
    await until(async () => started.exitCode !== null || (await fetch(`${url}/ready`).catch(() => null))?.ok, Boolean, 'the backend', 60);
    if (started.exitCode !== null) throw new Error(`The backend ended while starting:\n${output}`);
  };
  /** SIGTERM: what `docker stop` sends. SIGKILL: a crash, nothing is written any more. */
  const stop = async (signal: 'SIGTERM' | 'SIGKILL') => {
    const running = child;
    if (!running || running.exitCode !== null || running.signalCode !== null) return;
    const gone = once(running, 'exit');
    running.kill(signal);
    const late = setTimeout(() => running.kill('SIGKILL'), 30_000);
    await gone;
    clearTimeout(late);
    if (signal === 'SIGTERM' && running.signalCode === 'SIGKILL') throw new Error(`The backend did not end within 30 s of SIGTERM:\n${output}`);
  };
  const close = async () => { await stop('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); };

  let token = '';
  const api = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(url + route, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${text}`);
    return text ? JSON.parse(text) : null;
  };

  try {
    execFileSync(path.resolve('node_modules/.bin/prisma'), ['migrate', 'deploy'], { env, stdio: 'pipe' });
    await start();
    await api('POST', '/setup/init', admin);
    token = (await api('POST', '/auth/login', admin)).accessToken;
    await api('PUT', '/settings/webhooks', { ...(await api('GET', '/settings/webhooks')).defaults, validPerMinute: 10_000 });
  } catch (err) {
    await close(); // the test file has nothing yet that it could close
    throw err;
  }

  return {
    start, stop, close, api, musicDir: env.MUSIC_DIR,
    output: () => output,
    /** Asks the database file directly, also about what no route shows. */
    rows: (sql: string, ...params: (string | number)[]): any[] => {
      const db = new DatabaseSync(file);
      try { return db.prepare(sql).all(...params); } finally { db.close(); }
    },
    addServer: async (name: string, webqueryPort: number, server = testServer(1)): Promise<number> =>
      (await api('POST', '/servers', { name, host: '127.0.0.1', webqueryPort, apiKey: server.apiKey, sshPort: server.sshPort, sshUsername: 'serveradmin', sshPassword: server.apiKey })).id,
    addFlow: async (name: string, serverConfigId: number, nodes: Node[]): Promise<number> => {
      const { id } = await api('POST', '/bots', { name, serverConfigId, virtualServerId: SID, flowData: flowData(nodes) });
      await api('POST', `/bots/${id}/enable`);
      return id;
    },
    /** One webhook call: the answer, or status 0 when the backend was gone before it answered. */
    call: async (webhookPath: string, body: object = {}): Promise<{ status: number; body: any }> => {
      try {
        const res = await fetch(`${url}/bots/webhook/${webhookPath}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-secret': webhookSecret }, body: JSON.stringify(body) });
        return { status: res.status, body: await res.json() };
      } catch { return { status: 0, body: null }; }
    },
  };
}

/**
 * A line between the backend and TeamSpeak's WebQuery that can fail: nothing is made up, only passed on or not.
 * `down` refuses every connection; a request holding `hold` never reaches TeamSpeak; one holding `loseAnswer` does, but its answer never comes back.
 */
export async function relay(target: number) {
  const fault: { hold?: string; loseAnswer?: string } = {};
  /** Set once the request in question came by. */
  const seen = { held: false, answerLost: false };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((near) => {
    const far = net.connect(target, '127.0.0.1');
    let lose = false;
    for (const s of [near, far]) {
      sockets.add(s);
      s.on('error', () => {});
      s.on('close', () => { sockets.delete(s); far.destroy(); if (!lose) near.destroy(); });
    }
    near.on('data', (d) => {
      if (fault.hold && d.includes(fault.hold)) { seen.held = true; return; }
      if (fault.loseAnswer && d.includes(fault.loseAnswer)) lose = true;
      far.write(d);
    });
    far.on('data', (d) => { if (lose) seen.answerLost = true; else near.write(d); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const down = async () => { const closed = once(server, 'close'); server.close(); for (const s of sockets) s.destroy(); await closed; };
  return { port, fault, seen, down, up: () => new Promise<void>((r) => server.listen(port, '127.0.0.1', r)) };
}
