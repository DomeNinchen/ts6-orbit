import type { UserPermission } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { mayRole } from '../utils/role-table.js';
import { grantCovers, grantOf } from '../utils/vs-access.js';
import { protectedTargets } from '../utils/protected-groups.js';
import { recordChange } from '../utils/change-log.js';
import { banidsOf, personOf, recordModeration, type ModerationRecord } from '../utils/moderation-history.js';

// What the Telegram bot does on a TeamSpeak server (issue #506, stage 2). Every action runs the same
// checks the web routes run for the same request - the permission (mayRole), the access to the
// connection and virtual server (UserServerAccess / UserVirtualServerAccess, as requireServerAccess),
// protected server groups for kick and move - and lands in the change log like the web's, marked
// "via Telegram". The web routes stay the reference: clients.routes.ts, server-groups.routes.ts,
// virtual-servers.routes.ts.

export interface ActingUser { id: number; username: string; role: string }

/** Why an action was refused; the bot turns the code into a text in the user's language. */
export class TelegramActionError extends Error {
  constructor(public readonly code: 'permission' | 'access' | 'protected' | 'gone' | 'no-webquery' | 'teamspeak', detail = '') {
    super(detail || code);
  }
}

export interface ServerChoice { configId: number; sid: number; label: string }
export interface OnlineClient { clid: number; uid: string; cldbid: number; nickname: string; cid: number; groups: number[] }

/** A message's text is cut to this many characters (TeamSpeak took 2000 in our tests; kept well below). */
export const MESSAGE_MAX = 1000;

const rows = (v: unknown) => (Array.isArray(v) ? v : v ? [v] : []) as Array<Record<string, unknown>>;
const ids = (v: unknown) => String(v ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);

export class TelegramActions {
  constructor(private readonly prisma: PrismaClient, private readonly pool: ConnectionPool) {}

  may(user: ActingUser, permission: UserPermission): boolean {
    return mayRole(user.role, permission);
  }

  /** As requireServerAccess: an admin everywhere but the instance (sid 0), others by their grant. */
  async mayAccess(user: ActingUser, configId: number, sid: number): Promise<boolean> {
    if (!Number.isInteger(sid) || sid <= 0) return false;
    if (user.role === 'admin') return true;
    return grantCovers(await grantOf(this.prisma, user.id, configId), sid);
  }

  /** Every running virtual server the user may reach on a connection with WebQuery. */
  async servers(user: ActingUser): Promise<ServerChoice[]> {
    const configs = await this.prisma.tsServerConfig.findMany({ select: { id: true, name: true }, orderBy: { id: 'asc' } });
    const out: ServerChoice[] = [];
    for (const cfg of configs) {
      const client = this.pool.tryGetClient(cfg.id);
      if (!client) continue;
      let list: Array<Record<string, unknown>>;
      try { list = rows(await client.execute(0, 'serverlist')); } catch { continue; }
      for (const vs of list) {
        const sid = Number(vs.virtualserver_id);
        if (vs.virtualserver_status !== 'online' || !(await this.mayAccess(user, cfg.id, sid))) continue;
        out.push({ configId: cfg.id, sid, label: `${cfg.name} / ${String(vs.virtualserver_name ?? sid)}` });
      }
    }
    return out;
  }

  /** The client for an action; refused without access, or when the connection has no WebQuery. */
  private async client(user: ActingUser, configId: number, sid: number, permission: UserPermission): Promise<WebQueryClient> {
    if (!this.may(user, 'telegram.use') || !this.may(user, permission)) throw new TelegramActionError('permission', permission);
    if (!(await this.mayAccess(user, configId, sid))) throw new TelegramActionError('access');
    const client = this.pool.tryGetClient(configId);
    if (!client) throw new TelegramActionError('no-webquery');
    return client;
  }

  /** People online (query clients left out), with the channel names. Needs server.view like the client list. */
  async online(user: ActingUser, configId: number, sid: number): Promise<{ clients: OnlineClient[]; channels: Map<number, string> }> {
    const client = await this.client(user, configId, sid, 'server.view');
    const [list, chans] = await Promise.all([
      client.execute(sid, 'clientlist', { '-uid': '', '-groups': '' }),
      client.execute(sid, 'channellist'),
    ]).catch((err) => { throw new TelegramActionError('teamspeak', String(err?.message ?? err)); });
    const channels = new Map(rows(chans).map((c) => [Number(c.cid), String(c.channel_name ?? c.cid)] as [number, string]));
    const clients = rows(list)
      .filter((c) => String(c.client_type ?? '0') === '0')
      .map((c) => ({
        clid: Number(c.clid), uid: String(c.client_unique_identifier ?? ''), cldbid: Number(c.client_database_id),
        nickname: String(c.client_nickname ?? c.clid), cid: Number(c.cid), groups: ids(c.client_servergroups),
      }))
      .sort((a, b) => a.nickname.localeCompare(b.nickname));
    return { clients, channels };
  }

  /** Channels to move to (needs clients.move). */
  async channels(user: ActingUser, configId: number, sid: number): Promise<Array<{ cid: number; name: string }>> {
    const client = await this.client(user, configId, sid, 'clients.move');
    return rows(await client.execute(sid, 'channellist')).map((c) => ({ cid: Number(c.cid), name: String(c.channel_name ?? c.cid) }));
  }

  /** Regular server groups (type 1) to give (needs groups.members). */
  async serverGroups(user: ActingUser, configId: number, sid: number): Promise<Array<{ sgid: number; name: string }>> {
    const client = await this.client(user, configId, sid, 'groups.members');
    return rows(await client.execute(sid, 'servergrouplist'))
      .filter((g) => String(g.type) === '1')
      .map((g) => ({ sgid: Number(g.sgid), name: String(g.name ?? g.sgid) }));
  }

  /** The client still connected under this clid with the same identity, or 'gone' (a clid is reused after a reconnect). */
  private async target(client: WebQueryClient, sid: number, clid: number, uid: string): Promise<Record<string, unknown>> {
    const list = rows(await client.execute(sid, 'clientlist', { '-uid': '' }));
    const c = list.find((x) => Number(x.clid) === clid);
    if (!c || String(c.client_unique_identifier ?? '') !== uid) throw new TelegramActionError('gone');
    return c;
  }

  private async refuseProtected(user: ActingUser, client: WebQueryClient, configId: number, sid: number, clid: number): Promise<void> {
    const hit = await protectedTargets(this.prisma, client, configId, sid, user.role, [clid]);
    if (hit.length) throw new TelegramActionError('protected', hit.join(', '));
  }

  private history(user: ActingUser, configId: number, sid: number, c: Record<string, unknown>, record: Omit<ModerationRecord, 'person'>): Promise<void> {
    return recordModeration(this.prisma, { serverConfigId: configId, sid, source: 'telegram', actor: user.username, actorUserId: user.id }, [{ person: personOf(c), ...record }]);
  }

  async kick(user: ActingUser, configId: number, sid: number, clid: number, uid: string): Promise<string> {
    const client = await this.client(user, configId, sid, 'clients.kick');
    const c = await this.target(client, sid, clid, uid);
    await this.refuseProtected(user, client, configId, sid, clid);
    await this.run(user, { configId, sid, area: 'clients', route: '/servers/:configId/vs/:sid/clients/:clid/kick', targetId: String(clid), body: { client: c.client_nickname } },
      () => client.execute(sid, 'clientkick', { clid: String(clid), reasonid: 5 }));
    await this.history(user, configId, sid, c, { kind: 'kick' });
    return String(c.client_nickname);
  }

  /** Ban by clid like the web's POST /clients/:clid/ban; `seconds` 0 = permanent. */
  async ban(user: ActingUser, configId: number, sid: number, clid: number, uid: string, seconds: number): Promise<string> {
    const client = await this.client(user, configId, sid, 'clients.ban');
    const c = await this.target(client, sid, clid, uid);
    await this.refuseProtected(user, client, configId, sid, clid);
    // The banned client sees the reason; who banned stays in the change log, not in front of them.
    const banreason = 'Banned via TS6 Orbit';
    const made = await this.run(user, { configId, sid, area: 'clients', route: '/servers/:configId/vs/:sid/clients/:clid/ban', targetId: String(clid), body: { client: c.client_nickname, time: seconds, banreason } },
      () => client.execute(sid, 'banclient', { clid: String(clid), time: seconds, banreason }));
    await this.history(user, configId, sid, c, { kind: 'ban', reason: banreason, durationSeconds: seconds, banids: banidsOf(made) });
    return String(c.client_nickname);
  }

  async move(user: ActingUser, configId: number, sid: number, clid: number, uid: string, cid: number): Promise<string> {
    const client = await this.client(user, configId, sid, 'clients.move');
    const c = await this.target(client, sid, clid, uid);
    await this.refuseProtected(user, client, configId, sid, clid);
    await this.run(user, { configId, sid, area: 'clients', route: '/servers/:configId/vs/:sid/clients/:clid/move', targetId: String(clid), body: { client: c.client_nickname, cid } },
      () => client.execute(sid, 'clientmove', { clid: String(clid), cid: String(cid) }));
    await this.history(user, configId, sid, c, { kind: 'move', channelId: cid });
    return String(c.client_nickname);
  }

  /** Server group membership, by the client's database id - like the web's POST /server-groups/:sgid/members. */
  async addGroup(user: ActingUser, configId: number, sid: number, clid: number, uid: string, sgid: number): Promise<string> {
    const client = await this.client(user, configId, sid, 'groups.members');
    const c = await this.target(client, sid, clid, uid);
    const cldbid = String(c.client_database_id ?? '');
    if (!cldbid) {
      // clientlist -uid carries the database id; without it there is nothing to add.
      throw new TelegramActionError('gone');
    }
    await this.run(user, { configId, sid, area: 'server-groups', route: '/servers/:configId/vs/:sid/server-groups/:sgid/members', targetId: String(sgid), body: { cldbid, client: c.client_nickname } },
      () => client.execute(sid, 'servergroupaddclient', { sgid: String(sgid), cldbid }));
    return String(c.client_nickname);
  }

  async messageClient(user: ActingUser, configId: number, sid: number, clid: number, uid: string, text: string): Promise<string> {
    const client = await this.client(user, configId, sid, 'clients.message');
    const c = await this.target(client, sid, clid, uid);
    const msg = text.slice(0, MESSAGE_MAX);
    await this.run(user, { configId, sid, area: 'clients', route: '/servers/:configId/vs/:sid/clients/:clid/message', targetId: String(clid), body: { client: c.client_nickname, msg } },
      () => client.execute(sid, 'sendtextmessage', { targetmode: 1, target: String(clid), msg }));
    return String(c.client_nickname);
  }

  /** To everyone on the virtual server (targetmode 3) - needs vserver.edit like the web's server message. */
  async messageServer(user: ActingUser, configId: number, sid: number, text: string): Promise<void> {
    const client = await this.client(user, configId, sid, 'vserver.edit');
    const msg = text.slice(0, MESSAGE_MAX);
    await this.run(user, { configId, sid, area: 'virtual-servers', route: '/servers/:configId/virtual-servers/:sid/message', targetId: String(sid), body: { msg } },
      () => client.execute(sid, 'sendtextmessage', { targetmode: 3, msg }));
  }

  /** Runs the TeamSpeak command and writes its change-log row either way, as the web's middleware does. */
  private async run(
    user: ActingUser,
    entry: { configId: number; sid: number; area: string; route: string; targetId: string; body: Record<string, unknown> },
    action: () => Promise<unknown>,
  ): Promise<unknown> {
    const startedAt = Date.now();
    let error: string | null = null;
    let answer: unknown;
    try {
      answer = await action();
    } catch (err: any) {
      error = String(err?.message ?? err);
    }
    recordChange(this.prisma, {
      createdAt: new Date(startedAt), userId: user.id, username: user.username, role: user.role, ip: null,
      method: 'POST', area: entry.area, routePattern: `${entry.route} (via Telegram)`,
      serverConfigId: entry.configId, virtualServerId: entry.sid, targetId: entry.targetId,
      body: JSON.stringify({ ...entry.body, via: 'telegram' }),
      status: error ? 'error' : 'ok', httpStatus: error ? 502 : 200, errorMessage: error, durationMs: Date.now() - startedAt,
      loggedToTeamSpeak: false, changes: null,
    });
    if (error) throw new TelegramActionError('teamspeak', error);
    return answer;
  }
}
