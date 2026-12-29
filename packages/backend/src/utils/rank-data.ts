import {
  RANK_IMPORT_PREVIEW_MAX, rankTierIndex,
  type RankDataExport, type RankDataImportBody, type RankDataImportMode, type RankDataImportPreview, type RankDataImportRow, type RankDataImportStatus, type RankDataRow, type RankTier,
} from '@ts6/common';
import type { PrismaClient, RankMember } from '../generated/prisma/client.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { tsApiErrorFrom } from '../ts-client/webquery-client.js';

// Rank data as a file (#706): who has which time, matched by unique ID.

/** Measured on TeamSpeak 6.0.0-beta15: 150 unique IDs in one command work, 190 are too long. */
const LOOKUP_BLOCK = 100;
const HOURS_DIGITS = 4;
const hours = (seconds: number) => Number((seconds / 3600).toFixed(HOURS_DIGITS));

type Known = { cldbid: number; uid: string; nickname: string };

/** The client database entries of many unique (or database) ids. Unknown ones are left out: TeamSpeak then reports 512 but still answers with the others. */
async function lookUp(client: WebQueryClient, sid: number, by: 'cluid' | 'cldbid', ids: string[]): Promise<Known[]> {
  const out: Known[] = [];
  for (let i = 0; i < ids.length; i += LOOKUP_BLOCK) {
    const answer = await client.executeRaw(sid, by === 'cluid' ? 'clientgetnamefromuid' : 'clientgetnamefromdbid', ids.slice(i, i + LOOKUP_BLOCK).map((id) => ({ [by]: id })));
    if (answer.status.code !== 0 && answer.status.code !== 512) throw tsApiErrorFrom({ ...answer.status, extra_message: answer.status.extraMessage });
    for (const r of answer.body as Array<Record<string, unknown>>) {
      if (Number(r.cldbid) > 0 && r.cluid) out.push({ cldbid: Number(r.cldbid), uid: String(r.cluid), nickname: String(r.name ?? '') });
    }
  }
  return out;
}

export async function exportRankData(prisma: PrismaClient, client: () => WebQueryClient, serverConfigId: number, sid: number): Promise<RankDataExport> {
  const members = await prisma.rankMember.findMany({ where: { serverConfigId, sid }, orderBy: [{ seconds: 'desc' }, { cldbid: 'asc' }] });
  // A time taken over from an old flow has no unique ID until the client is seen: TeamSpeak may know it.
  const without = members.filter((m) => !m.uid);
  const found = new Map((without.length ? await lookUp(client(), sid, 'cldbid', without.map((m) => String(m.cldbid))) : []).map((k) => [k.cldbid, k]));
  const rows = members.flatMap((m): RankDataRow[] => {
    const uid = m.uid ?? found.get(m.cldbid)?.uid;
    return uid ? [{ uid, nickname: m.nickname || (found.get(m.cldbid)?.nickname ?? ''), hours: hours(m.seconds) }] : [];
  });
  return { rows, withoutUid: members.length - rows.length };
}

export interface RankImportEntry extends RankDataImportRow {
  cldbid: number | null;
  member: RankMember | null;
  /** The database id was another identity's: its time is not this client's. */
  otherIdentity: boolean;
  fileSeconds: number;
  deltaSeconds: number;
}

/** What an import does to each unique ID of the file. Pure. */
export function planRankImport(rows: RankDataRow[], mode: RankDataImportMode, known: Known[], members: RankMember[]): RankImportEntry[] {
  const file = new Map<string, { row: RankDataRow; times: number }>();
  for (const row of rows) {
    const seen = file.get(row.uid);
    file.set(row.uid, { row: seen && seen.row.hours >= row.hours ? seen.row : row, times: (seen?.times ?? 0) + 1 });
  }
  const byUid = new Map(known.map((k) => [k.uid, k]));
  const byDbid = new Map(members.map((m) => [m.cldbid, m]));
  return [...file.values()].map(({ row, times }) => {
    const k = byUid.get(row.uid);
    const stored = (k && byDbid.get(k.cldbid)) ?? null;
    const otherIdentity = !!stored?.uid && stored.uid !== row.uid;
    const member = otherIdentity ? null : stored;
    const fileSeconds = row.hours * 3600;
    const before = member?.seconds ?? 0;
    const after = mode === 'add' ? before + fileSeconds : fileSeconds;
    // The file carries four digits: what an export and an import of the same time differ by is not a change.
    const same = !!member && hours(after) === hours(before);
    const status: RankDataImportStatus = !k ? 'unknown' : same ? 'unchanged' : member ? 'changed' : 'new';
    return {
      uid: row.uid, nickname: k?.nickname || row.nickname, status, times,
      fileHours: row.hours, currentHours: member ? hours(before) : null, afterHours: k ? hours(same ? before : after) : null,
      cldbid: k?.cldbid ?? null, member, otherIdentity, fileSeconds, deltaSeconds: k && !same ? after - before : 0,
    };
  });
}

export function rankImportPreview(plan: RankImportEntry[]): RankDataImportPreview {
  const of = (status: RankDataImportStatus) => plan.filter((e) => e.status === status);
  const groups = (['unknown', 'changed', 'new', 'unchanged'] as const).map((status) => [status, of(status)] as const);
  return {
    counts: { ...(Object.fromEntries(groups.map(([s, l]) => [s, l.length])) as Record<RankDataImportStatus, number>), duplicates: plan.filter((e) => e.times > 1).length },
    rows: groups.flatMap(([, list]) => list
      .sort((a, b) => Number(b.times > 1) - Number(a.times > 1) || b.fileHours - a.fileHours)
      .slice(0, RANK_IMPORT_PREVIEW_MAX)
      .map(({ uid, nickname, status, times, fileHours, currentHours, afterHours }) => ({ uid, nickname, status, times, fileHours, currentHours, afterHours }))),
  };
}

export async function readRankImport(prisma: PrismaClient, client: WebQueryClient, vs: { serverConfigId: number; sid: number }, body: RankDataImportBody): Promise<RankImportEntry[]> {
  const known = await lookUp(client, vs.sid, 'cluid', [...new Set(body.rows.map((r) => r.uid))]);
  // All of them: a list of up to 20,000 ids is more than SQLite takes as parameters.
  const members = await prisma.rankMember.findMany({ where: vs });
  return planRankImport(body.rows, body.mode, known, members);
}

/** Stores the import in one transaction; the clients whose tier changes come back. */
export async function writeRankImport(
  prisma: PrismaClient, vs: { serverConfigId: number; sid: number }, plan: RankImportEntry[],
  body: Pick<RankDataImportBody, 'mode' | 'fileName'>, by: { id: number | null; username: string }, tiers: readonly RankTier[],
): Promise<number[]> {
  const todo = plan.filter((e) => e.status === 'new' || e.status === 'changed');
  const fresh = (e: RankImportEntry) => ({ uid: e.uid, nickname: e.nickname, seconds: e.fileSeconds, activeSeconds: e.fileSeconds });
  await prisma.$transaction([
    ...todo.filter((e) => e.otherIdentity).map((e) => prisma.rankMember.deleteMany({ where: { ...vs, cldbid: e.cldbid! } })),
    prisma.rankMember.createMany({ data: todo.filter((e) => !e.member).map((e) => ({ ...vs, cldbid: e.cldbid!, ...fresh(e) })) }),
    // One statement for all: 20,000 single updates would hold the database for many seconds.
    // Added on top of what is stored: time counted since the plan was made is kept.
    prisma.$executeRaw`UPDATE "RankMember" SET "uid" = j.value ->> 1, "seconds" = (CASE WHEN ${body.mode} = 'add' THEN "seconds" ELSE 0 END) + (j.value ->> 2)
      FROM json_each(${JSON.stringify(todo.filter((e) => e.member).map((e) => [e.member!.id, e.uid, e.fileSeconds]))}) AS j WHERE "RankMember"."id" = j.value ->> 0`,
    prisma.rankAdjustment.createMany({
      data: todo.map((e) => ({
        ...vs, cldbid: e.cldbid!, deltaSeconds: e.deltaSeconds, source: 'file-import', reason: `${body.mode === 'add' ? 'added' : 'replaced'} from ${body.fileName || 'a file'}`,
        userId: by.id, username: by.username,
      })),
    }),
  ]);
  return todo.filter((e) => rankTierIndex(e.member?.seconds ?? 0, tiers) !== rankTierIndex((e.member?.seconds ?? 0) + e.deltaSeconds, tiers)).map((e) => e.cldbid!);
}
