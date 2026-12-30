import type { Request, Response } from 'express';
import type { BulkUndoAction, BulkUndoOffer, UserPermission } from '@ts6/common';
import type { BulkUndo, PrismaClient } from '../generated/prisma/client.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { TSApiError } from '../middleware/error-handler.js';
import { BulkSkip } from './bulk.js';
import type { BulkUndoLink } from './change-log-snapshots.js';
import { personOf, recordModeration, recordUnban, webOrigin } from './moderation-history.js';
import { protectedAmong } from './protected-groups.js';

/**
 * Taking a bulk action back (R9 stage 4): move, ban, set description and the client database's ban
 * leave how their targets were before, for 24 hours. A target that is no longer how the action left
 * it is skipped with the reason. TeamSpeak facts behind this (measured on 6.0.0-beta15): a ban id is
 * never given out twice, and a client keeps its database id over a reconnect but not its clid.
 */

const UNDO_MS = 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000; // hourly, like the change log
const ERR_INVALID_CLIENT_ID = 512;
const ERR_INVALID_BAN_ID = 3328;

/** `id` is what the action itself named its target by (clid, or cldbid for the client database). */
interface Target { id: number; name: string }
export type UndoData =
  /** To channel `cid`; each item with the channel it was in, and whether it was the profile's only connection. */
  | { action: 'move'; cid: number; items: Array<Target & { cldbid: number; cid: number; alone: boolean }> }
  | { action: 'ban' | 'clientdb-ban'; items: Array<Target & { banids: number[] }> }
  /** `text` as TeamSpeak stored it; each item with its old one. */
  | { action: 'describe'; text: string; items: Array<Target & { cldbid: number; text: string }> };

/** Taking an action back needs the right of the action itself. */
export const UNDO_PERMISSION: Record<BulkUndoAction, UserPermission> = {
  move: 'clients.move', ban: 'clients.ban', describe: 'clients.manage', 'clientdb-ban': 'clients.database',
};

type Row = Record<string, unknown>;
const rows = (answer: unknown): Row[] => (Array.isArray(answer) ? answer as Row[] : []);

/** A profile's description; clientlist does not carry it. Works for an offline client too. */
export async function readDescription(client: WebQueryClient, sid: number, cldbid: number): Promise<string> {
  return String(rows(await client.execute(sid, 'clientdbinfo', { cldbid }))[0]?.client_description ?? '');
}

/**
 * Keeps what a bulk action changed and offers to take it back, in the answer and in the change log.
 * Never throws: the action has already run, so without the row it only lacks the offer.
 */
export async function rememberUndo(req: Request, res: Response, data: UndoData): Promise<BulkUndoOffer> {
  if (data.items.length === 0) return {};
  try {
    const { id, expiresAt } = await (req.app.locals.prisma as PrismaClient).bulkUndo.create({
      data: {
        expiresAt: new Date(Date.now() + UNDO_MS),
        userId: req.user!.id,
        username: req.user!.username,
        serverConfigId: Number.parseInt(String(req.params.configId)),
        sid: Number.parseInt(String(req.params.sid)),
        action: data.action,
        data: JSON.stringify(data),
      },
    });
    res.locals.bulkUndo = { undoId: id } satisfies BulkUndoLink;
    return { undoId: id, undoExpiresAt: expiresAt.toISOString() };
  } catch (err: any) {
    console.warn(`[BulkUndo] Could not keep the undo data: ${err.message}`);
    return {};
  }
}

export const undoData = (row: Pick<BulkUndo, 'data'>): UndoData => JSON.parse(row.data);

/**
 * Reads what the checks need and returns the step that takes one target back: it throws a BulkSkip
 * for a target that is no longer how the action left it, and changes nothing in a dry run.
 */
export async function undoStep(req: Request, client: WebQueryClient, sid: number, undo: UndoData, dryRun: boolean): Promise<(id: number) => Promise<void>> {
  if (undo.action === 'move') {
    const items = new Map(undo.items.map((i) => [i.id, i]));
    const clients = rows(await client.execute(sid, 'clientlist', { '-uid': '', '-groups': '' }));
    const channels = new Set(rows(await client.execute(sid, 'channellist')).map((c) => Number(c.cid)));
    const protectedIds = await protectedAmong(req, clients);
    return async (id) => {
      const item = items.get(id)!;
      const same = clients.filter((c) => Number(c.client_database_id) === item.cldbid);
      // After a reconnect the client has a new clid. Which one it is can only be told while the profile has a single
      // connection, then and now; query clients of one login share a profile, so for them only the clid counts.
      const reconnected = item.alone && same.length === 1 && Number(same[0].client_type) === 0 ? same[0] : undefined;
      const c = same.find((x) => Number(x.clid) === id) ?? reconnected;
      if (!c) throw new BulkSkip('not-connected');
      if (Number(c.cid) !== undo.cid) throw new BulkSkip('changed');
      if (protectedIds.has(Number(c.clid))) throw new BulkSkip('protected');
      if (!channels.has(item.cid)) throw new BulkSkip('not-found');
      if (dryRun) return;
      await client.execute(sid, 'clientmove', { clid: String(c.clid), cid: item.cid });
      await recordModeration(req.app.locals.prisma, webOrigin(req), [{ person: personOf(c), kind: 'move', channelId: item.cid }]);
    };
  }

  if (undo.action === 'describe') {
    const items = new Map(undo.items.map((i) => [i.id, i]));
    // Only to fail here, before the undo is claimed, when the server does not answer (the other actions read a list anyway).
    await client.execute(sid, 'clientlist');
    return async (id) => {
      const { cldbid, text } = items.get(id)!;
      const now = await readDescription(client, sid, cldbid).catch((err) => {
        if (err instanceof TSApiError && err.code === ERR_INVALID_CLIENT_ID) throw new BulkSkip('not-found'); // the profile was deleted
        throw err;
      });
      if (now !== undo.text) throw new BulkSkip('changed');
      if (!dryRun) await client.execute(sid, 'clientdbedit', { cldbid, client_description: text }); // also for a client that is offline by now
    };
  }

  const items = new Map(undo.items.map((i) => [i.id, i]));
  const bans = new Set(rows(await client.execute(sid, 'banlist')).map((b) => Number(b.banid)));
  return async (id) => {
    const { banids } = items.get(id)!;
    const left = banids.filter((banid) => bans.has(banid));
    if (left.length === 0) throw new BulkSkip('not-found');
    if (dryRun) return;
    // Rules somebody deleted in TeamSpeak meanwhile: else the history would wait for them for ever.
    await recordUnban(req.app.locals.prisma, webOrigin(req), banids.filter((banid) => !bans.has(banid)));
    for (const banid of left) {
      await client.execute(sid, 'bandel', { banid }).catch((err) => {
        // Gone since the list was read: what the undo wanted.
        if (!(err instanceof TSApiError && err.code === ERR_INVALID_BAN_ID)) throw err;
      });
      await recordUnban(req.app.locals.prisma, webOrigin(req), [banid]);
    }
  };
}

export async function pruneBulkUndo(prisma: PrismaClient): Promise<number> {
  return (await prisma.bulkUndo.deleteMany({ where: { expiresAt: { lte: new Date() } } })).count;
}

/** An undo that a restart cut off (claimed, not finished) can be tried again; what it had already taken back is then skipped. */
export async function releaseCutOffUndos(prisma: PrismaClient): Promise<void> {
  await prisma.bulkUndo.updateMany({ where: { undoneAt: null, undoneBy: { not: null } }, data: { undoneBy: null } });
}

/** Deletes the undo data that is past its 24 hours, once now and then every hour. */
export function startBulkUndoPruner(prisma: PrismaClient): void {
  releaseCutOffUndos(prisma).catch((err) => console.warn(`[BulkUndo] Could not release cut-off undos: ${err.message}`));
  const run = () => pruneBulkUndo(prisma).catch((err) => console.warn(`[BulkUndo] Pruning failed: ${err.message}`));
  void run();
  setInterval(run, PRUNE_INTERVAL_MS).unref?.();
}
