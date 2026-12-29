import type { Request } from 'express';
import {
  MODERATION_LIMITS,
  MODERATION_RETENTION_DEFAULT_DAYS,
  MODERATION_RETENTION_MAX_DAYS,
  MODERATION_RETENTION_MIN_DAYS,
  type ModerationActionKind,
  type ModerationActionSource,
} from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';

// The history part of the moderation file (#703): the kicks, bans and moves the manager carried out, per client.
// Written right after TeamSpeak said ok. Nothing in here ever throws: the action has happened, a missing row must
// not turn it into an error.

type Row = Record<string, unknown>;
/** The one method of a query client needed here; bot flows bring their own. */
interface QueryClient { execute(sid: number, command: string, params?: Record<string, any>): Promise<any> }

/** A TeamSpeak unique ID: base64 (28 characters from TeamSpeak 3, 44 from TeamSpeak 6). */
export const isClientUid = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9+/]{1,64}={0,2}$/.test(value);

export interface Person { uid: string; nickname: string }

/** The client a clientlist (-uid) or clientinfo row is about; null for a query login, which has no file. */
export function personOf(row: Row | undefined): Person | null {
  const uid = String(row?.client_unique_identifier ?? '');
  if (!row || !uid || String(row.client_type ?? '0') !== '0') return null;
  return { uid, nickname: String(row.client_nickname ?? '') };
}

/** Who is connected as this clid. Asked before a kick or ban (afterwards nobody can tell any more); null when TeamSpeak does not say. */
export async function whoIs(client: QueryClient, sid: number, clid: number | string): Promise<Person | null> {
  try {
    const answer = await client.execute(sid, 'clientinfo', { clid: String(clid) });
    return personOf(Array.isArray(answer) ? answer[0] : answer);
  } catch {
    return null;
  }
}

/** The ban ids in the answer of banclient (one per address, unique ID and myTeamSpeak ID) or banadd. */
export function banidsOf(answer: unknown): number[] {
  return (Array.isArray(answer) ? answer as Row[] : []).map((b) => Number(b.banid)).filter((n) => n > 0);
}

export interface ModerationOrigin {
  serverConfigId: number;
  sid: number;
  source: ModerationActionSource;
  /** The user's name, or the bot flow's; '' for raid protection. */
  actor: string;
  actorUserId?: number;
}

export function webOrigin(req: Request): ModerationOrigin {
  return {
    serverConfigId: Number.parseInt(String(req.params.configId)), sid: Number.parseInt(String(req.params.sid)),
    source: 'web', actor: req.user?.username ?? 'unknown', actorUserId: req.user?.id,
  };
}

export interface ModerationRecord {
  /** null: not known, nothing is recorded. */
  person: Person | null;
  kind: ModerationActionKind;
  reason?: unknown;
  channelId?: unknown;
  durationSeconds?: unknown;
  banids?: number[];
  /** The case it belongs to, when that is known; otherwise the client's open one. */
  caseId?: number;
}

/** TeamSpeak's reasonid 4 is a kick out of the channel, 5 one off the server. */
export const kickKind = (reasonid: unknown): ModerationActionKind => (Number(reasonid) === 4 ? 'channel-kick' : 'kick');

/** A whole number the database can hand back again; a ban time beyond that would make the whole file unreadable. */
const INT_MAX = 2_147_483_647;
const int = (v: unknown): number | null => (Number.isInteger(Number(v)) && v !== undefined && v !== null && v !== '' ? Math.min(Number(v), INT_MAX) : null);

export async function recordModeration(prisma: PrismaClient, origin: ModerationOrigin, records: ModerationRecord[]): Promise<void> {
  try {
    const known = records.filter((r): r is ModerationRecord & { person: Person } => r.person !== null);
    if (known.length === 0) return;
    const { serverConfigId, sid } = origin;
    // A kick or ban while a case about the client is open belongs to that case. A move does not: an AFK mover's would pile up there.
    const uids = [...new Set(known.filter((r) => r.kind !== 'move').map((r) => r.person.uid))];
    const open = uids.length === 0 ? [] : await prisma.moderationCase.findMany({
      where: { serverConfigId, sid, status: 'open', clientUid: { in: uids } }, orderBy: { id: 'asc' }, select: { id: true, clientUid: true },
    });
    const caseOf = new Map(open.map((c) => [c.clientUid, c.id])); // the newest one wins
    // A case the caller named can have been deleted while TeamSpeak was busy; the action still belongs in the history.
    const named = known.flatMap((r) => r.caseId ?? []);
    const there = new Set(named.length === 0 ? [] : (await prisma.moderationCase.findMany({ where: { id: { in: named } }, select: { id: true } })).map((c) => c.id));
    await prisma.moderationAction.createMany({
      data: known.map((r) => ({
        serverConfigId, sid, clientUid: r.person.uid, clientNickname: r.person.nickname,
        kind: r.kind, source: origin.source, actor: origin.actor, actorUserId: origin.actorUserId ?? null,
        reason: r.reason ? String(r.reason).slice(0, MODERATION_LIMITS.reasonMax) : null,
        channelId: r.kind === 'move' ? int(r.channelId) : null,
        durationSeconds: r.kind === 'ban' ? int(r.durationSeconds) ?? 0 : null,
        banids: r.banids?.length ? `,${r.banids.join(',')},` : null,
        caseId: r.caseId !== undefined && there.has(r.caseId) ? r.caseId : (r.kind === 'move' ? null : caseOf.get(r.person.uid) ?? null),
      })),
    });
  } catch (err: any) {
    console.warn(`[Moderation] Could not write the history: ${err?.message ?? err}`);
  }
}

/** Marks the bans behind these ban ids as taken back - each once the last of its rules is gone. */
export async function recordUnban(prisma: PrismaClient, origin: Pick<ModerationOrigin, 'serverConfigId' | 'sid' | 'actor'>, banids: number[] | 'all'): Promise<void> {
  try {
    const where = { serverConfigId: origin.serverConfigId, sid: origin.sid, kind: 'ban', liftedAt: null };
    const lifted = { banids: null, liftedAt: new Date(), liftedBy: origin.actor };
    if (banids === 'all') {
      // One whose time was up already has ended by itself.
      const now = Date.now();
      const rows = await prisma.moderationAction.findMany({ where: { ...where, banids: { not: null } }, select: { id: true, createdAt: true, durationSeconds: true } });
      for (const r of rows) {
        if (!r.durationSeconds || r.createdAt.getTime() + r.durationSeconds * 1000 > now) await prisma.moderationAction.update({ where: { id: r.id }, data: lifted });
      }
      return;
    }
    for (const banid of banids) {
      const row = await prisma.moderationAction.findFirst({ where: { ...where, banids: { contains: `,${banid},` } }, select: { id: true, banids: true } });
      if (!row) continue; // made in a TeamSpeak client, or before the history existed
      const left = row.banids!.split(',').filter((b) => b && b !== String(banid));
      await prisma.moderationAction.update({ where: { id: row.id }, data: left.length ? { banids: `,${left.join(',')},` } : lifted });
    }
  } catch (err: any) {
    console.warn(`[Moderation] Could not mark a ban as taken back: ${err?.message ?? err}`);
  }
}

// --- Retention ----------------------------------------------------------------

const KEY_RETENTION = 'moderation_history_retention_days';
const DAY_MS = 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export function isValidModerationRetention(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MODERATION_RETENTION_MIN_DAYS && value <= MODERATION_RETENTION_MAX_DAYS;
}

export async function getModerationRetentionDays(prisma: PrismaClient): Promise<number> {
  const row = await prisma.appSetting.findUnique({ where: { key: KEY_RETENTION } });
  const value = row ? Number(row.value) : Number.NaN;
  return isValidModerationRetention(value) ? value : MODERATION_RETENTION_DEFAULT_DAYS;
}

export async function setModerationRetentionDays(prisma: PrismaClient, days: number): Promise<void> {
  await prisma.appSetting.upsert({ where: { key: KEY_RETENTION }, create: { key: KEY_RETENTION, value: String(days) }, update: { value: String(days) } });
}

/** Only what belongs to no case goes; cases, warnings and notes stay until an admin deletes them. */
export async function pruneModerationHistory(prisma: PrismaClient, now = Date.now()): Promise<number> {
  const cutoff = new Date(now - (await getModerationRetentionDays(prisma)) * DAY_MS);
  return (await prisma.moderationAction.deleteMany({ where: { caseId: null, createdAt: { lt: cutoff } } })).count;
}

export function startModerationPruner(prisma: PrismaClient): void {
  const run = () => pruneModerationHistory(prisma).catch((err) => console.warn(`[Moderation] Pruning failed: ${err.message}`));
  void run();
  setInterval(run, PRUNE_INTERVAL_MS).unref?.();
}
