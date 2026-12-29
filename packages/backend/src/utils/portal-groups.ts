import type { Request } from 'express';
import { TEMP_GROUP_OPEN_STATES, type PortalGroupCheck, type UiChangeMethod } from '@ts6/common';
import type { PortalUser, PrismaClient } from '../generated/prisma/client.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { clientIpOf } from './connection-journal.js';
import { getChangeLogSettings } from './change-log-settings.js';
import { recordChange } from './change-log.js';
import { protectedGroupIds } from './protected-groups.js';

// The portal function "Groups" (roadmap #30): TeamSpeak users give themselves selectable server groups
// and take them away again. Helpers shared by the portal route and the admin page's group check.

const rows = (r: unknown): any[] => (Array.isArray(r) ? r : r ? [r] : []);

export interface ServerGroupFacts {
  /** Regular server groups (type 1), by sgid. */
  regular: Map<number, string>;
  defaultGroup: number;
  protectedIds: Set<number>;
}

/** What decides whether a group can be selectable at all, read live (a group may have changed since the admin ticked it). */
export async function readServerGroupFacts(prisma: PrismaClient, client: WebQueryClient, serverConfigId: number, sid: number): Promise<ServerGroupFacts> {
  const [list, info, protectedIds] = await Promise.all([
    client.execute(sid, 'servergrouplist'),
    client.execute(sid, 'serverinfo'),
    protectedGroupIds(prisma, serverConfigId, sid),
  ]);
  const regular = new Map<number, string>();
  for (const g of rows(list)) if (String(g.type) === '1') regular.set(Number(g.sgid), String(g.name ?? ''));
  return { regular, defaultGroup: Number(rows(info)[0]?.virtualserver_default_server_group), protectedIds };
}

/** Why a group can never be given through the portal, or null: not a regular group, the default group, protected. */
export function groupBlocked(facts: ServerGroupFacts, sgid: number): 'missing' | 'default' | 'protected' | null {
  if (!facts.regular.has(sgid)) return 'missing';
  if (sgid === facts.defaultGroup) return 'default';
  if (facts.protectedIds.has(sgid)) return 'protected';
  return null;
}

/** The groups this database entry holds as a running temporary membership (R13); the portal leaves those alone. */
export async function temporaryGroupIds(prisma: PrismaClient, user: Pick<PortalUser, 'serverConfigId' | 'sid' | 'cldbid'>): Promise<Set<number>> {
  const open = await prisma.temporaryServerGroup.findMany({
    where: { serverConfigId: user.serverConfigId, sid: user.sid, cldbid: user.cldbid, state: { in: [...TEMP_GROUP_OPEN_STATES] } },
    select: { sgid: true },
  });
  return new Set(open.map((r) => r.sgid));
}

// Permissions that only shape a group's look and protect the group itself; everything else is a right
// its members get (his decision 1: a warning on the admin page, not a block). Measured on beta14: a new
// group carries b_group_is_permanent and the three i_group_needed_* powers.
const LOOK_AND_PROTECTION = new Set([
  'b_group_is_permanent',
  'i_icon_id',
  'i_group_sort_id',
  'i_group_show_name_in_tree',
  'i_group_auto_update_type',
  'i_group_auto_update_max_value',
]);

/** The permissions of a group that give its members something: set to a non-zero value, not a "needed" power. */
export function grantedRights(perms: Array<{ permsid?: unknown; permvalue?: unknown }>): string[] {
  return perms
    .filter((p) => {
      const id = String(p.permsid ?? '');
      return id && !LOOK_AND_PROTECTION.has(id) && !id.includes('_needed_') && Number(p.permvalue) !== 0;
    })
    .map((p) => String(p.permsid));
}

async function ownPower(client: WebQueryClient, sid: number, permsid: string): Promise<number> {
  const r = rows(await client.execute(sid, 'permget', { permsid }))[0];
  return Number(r?.permvalue ?? 0);
}

function permValue(perms: any[], permsid: string): number {
  return Number(perms.find((p) => p.permsid === permsid)?.permvalue ?? 0);
}

/**
 * The admin page's view of every regular server group: whether it can be selectable, whether the giving
 * connection has the power for it (TeamSpeak answers 2568 otherwise, measured: for adding AND removing),
 * and which rights it grants.
 */
export async function checkSelectableGroups(prisma: PrismaClient, giver: WebQueryClient, serverConfigId: number, sid: number): Promise<PortalGroupCheck[]> {
  const facts = await readServerGroupFacts(prisma, giver, serverConfigId, sid);
  const [addPower, removePower] = await Promise.all([
    ownPower(giver, sid, 'i_group_member_add_power'),
    ownPower(giver, sid, 'i_group_member_remove_power'),
  ]);
  const out: PortalGroupCheck[] = [];
  for (const [sgid, name] of facts.regular) {
    const perms = rows(await giver.execute(sid, 'servergrouppermlist', { sgid, '-permsid': '' }));
    const blocked = groupBlocked(facts, sgid);
    out.push({
      sgid,
      name,
      blocked: blocked === 'missing' ? null : blocked,
      tooPowerful: permValue(perms, 'i_group_needed_member_add_power') > addPower || permValue(perms, 'i_group_needed_member_remove_power') > removePower,
      rights: grantedRights(perms),
    });
  }
  return out;
}

/**
 * Changes per identity in a sliding window (his decision 5). In memory: a restart forgets the counts,
 * which costs at most one more window of changes.
 */
export class ChangeLimiter {
  private hits = new Map<number, number[]>();
  constructor(private max: number, private windowMs: number) {}

  /** How many changes of `key` count right now. */
  count(key: number, now = Date.now()): number {
    return (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs).length;
  }

  /** Counts one change for `key`; false when the limit is reached (nothing counted then). */
  take(key: number, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.max) { this.hits.set(key, recent); return false; }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.every((t) => now - t >= this.windowMs)) this.hits.delete(k);
    return true;
  }
}

const running = new Map<number, Promise<unknown>>();

/**
 * Runs `fn` after every earlier call with the same key has ended (each one's failure stays its own).
 * In memory, like the limiter: one backend process serves the portal.
 */
export function oneAtATime<T>(key: number, fn: () => Promise<T>): Promise<T> {
  const before = running.get(key) ?? Promise.resolve();
  const mine = before.then(fn, fn);
  const settled = mine.catch(() => undefined);
  running.set(key, settled);
  void settled.then(() => { if (running.get(key) === settled) running.delete(key); });
  return mine;
}

/**
 * One row in the change log for a portal change (his decision 4): no web user, the identity as
 * "Portal: <nickname> (<uid>)", role "portal", area "portal". Written after the change, like every
 * non-critical change; nothing when the change log is off.
 */
export async function recordPortalChange(
  req: Request,
  user: PortalUser,
  change: { method: UiChangeMethod; route: string; targetId: string | null; body: Record<string, unknown>; httpStatus: number; error: string | null; startedAt: number },
): Promise<void> {
  const prisma = req.app.locals.prisma as PrismaClient;
  try {
    const settings = await getChangeLogSettings(prisma);
    if (!settings.enabled) return;
    const ok = change.httpStatus < 400;
    recordChange(prisma, {
      createdAt: new Date(change.startedAt),
      userId: null,
      username: `Portal: ${user.nickname} (${user.uid})`,
      role: 'portal',
      ip: settings.recordIp ? clientIpOf(req) : null,
      method: change.method,
      area: 'portal',
      routePattern: change.route,
      serverConfigId: user.serverConfigId,
      virtualServerId: user.sid,
      targetId: change.targetId,
      body: JSON.stringify(change.body),
      status: ok ? 'ok' : change.httpStatus === 403 ? 'denied' : 'error',
      httpStatus: change.httpStatus,
      errorMessage: ok ? null : change.error,
      durationMs: Date.now() - change.startedAt,
      loggedToTeamSpeak: false,
      changes: null,
    });
  } catch (err: any) {
    console.warn(`[Portal] Change log entry for ${user.uid} failed: ${err?.message ?? err}`);
  }
}
