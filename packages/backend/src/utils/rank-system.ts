import type { PrismaClient } from '../generated/prisma/client.js';
import { RANK_DEFAULTS, TEMP_GROUP_OPEN_STATES, rankSettingsProblem, rankTierIndex, type RankSettings, type RankSystemStatus } from '@ts6/common';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { ConnectionUnavailableError, TSApiError } from '../middleware/error-handler.js';
import { bonusAllowed, channelFactor, correctionChanges, creditSeconds, dayRollover, dayStart, decayDue, decayStep, factorFor, mergeSeen, tierChanges } from './rank-logic.js';

// The rank system (roadmap #38/#39): per enabled virtual server one client list per tick, active time
// credited by group factor, tier groups given (and lower ones taken) right away; an hourly pass drops
// members who were inactive for too long by one tier. Promotions and drops go to the server log only
// (his decision 10), time changes that were not counted to RankAdjustment.

const CLIENTLIST_FLAGS = { '-uid': '', '-times': '', '-voice': '', '-groups': '', '-away': '' };
const DECAY_PASS_MS = 60 * 60 * 1000;
const rows = (r: unknown): any[] => (Array.isArray(r) ? r : r ? [r] : []);

export function parseRankSettings(json: string | null | undefined): RankSettings {
  let parsed: unknown = null;
  try { parsed = json ? JSON.parse(json) : null; } catch { /* broken JSON = defaults */ }
  const merged = { ...RANK_DEFAULTS, ...(parsed && typeof parsed === 'object' ? parsed : {}) } as RankSettings;
  return rankSettingsProblem(merged) ? { ...RANK_DEFAULTS } : merged;
}

/** What a refused group change means for the next ticks: a deleted group or missing power is not tried again until the settings are saved. */
export function groupErrorNote(err: unknown): { stop: boolean; note: string } | null {
  if (err instanceof TSApiError) {
    if (err.code === 2561 || err.code === 2563) return null; // already a member / not a member: nothing to do
    if (err.code === 2560) return { stop: true, note: 'the server group no longer exists (2560)' };
    if (err.code === 2568) return { stop: true, note: `missing power: ${err.failedPermission ?? 'i_group_member_add_power'} (2568)` };
    return { stop: false, note: `${err.code} ${err.message}` };
  }
  return { stop: false, note: err instanceof Error ? err.message : String(err) };
}

/** What a Give Rank Time node did: `hours` actually changed (after the daily limit and the floor at 0). */
export interface RankBonusOutcome {
  result: 'ok' | 'capped' | 'off' | 'excluded' | 'unknown';
  hours: number;
}

export interface RankSystemDeps {
  prisma: PrismaClient;
  pool: ConnectionPool;
}

interface VsState {
  configId: number;
  sid: number;
  settings: RankSettings;
  timer: ReturnType<typeof setInterval> | null;
  inFlight: boolean;
  lastTickAt: Date | null;
  lastError: { at: Date; note: string } | null;
  groupErrors: Map<number, string>;
}

const keyOf = (configId: number, sid: number) => `${configId}:${sid}`;

export class RankSystemService {
  private vs = new Map<string, VsState>();
  private decayTimer: ReturnType<typeof setInterval> | null = null;
  private decayRunning = false;

  constructor(private readonly deps: RankSystemDeps) {}

  async start(): Promise<void> {
    const list = await this.deps.prisma.rankSystem.findMany({ where: { enabled: true } });
    for (const row of list) this.load(row.serverConfigId, row.sid, parseRankSettings(row.settings));
    // The due time is the members' own dates, so a backend that restarts often still drops them.
    void this.decayPass();
    this.decayTimer = setInterval(() => void this.decayPass(), DECAY_PASS_MS);
    this.decayTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.decayTimer) clearInterval(this.decayTimer);
    this.decayTimer = null;
    for (const st of this.vs.values()) if (st.timer) clearInterval(st.timer);
    this.vs.clear();
  }

  /** After the settings of one virtual server were saved (or the server was deleted). */
  async reload(configId: number, sid: number): Promise<void> {
    const key = keyOf(configId, sid);
    const old = this.vs.get(key);
    if (old?.timer) clearInterval(old.timer);
    this.vs.delete(key);
    const row = await this.deps.prisma.rankSystem.findUnique({ where: { serverConfigId_sid: { serverConfigId: configId, sid } } });
    if (row?.enabled) this.load(configId, sid, parseRankSettings(row.settings));
  }

  status(configId: number, sid: number, members: number): RankSystemStatus {
    const st = this.vs.get(keyOf(configId, sid));
    return {
      running: !!st,
      lastTickAt: st?.lastTickAt?.toISOString() ?? null,
      lastError: st?.lastError ? { at: st.lastError.at.toISOString(), note: st.lastError.note } : null,
      groupErrors: st ? [...st.groupErrors].map(([groupId, note]) => ({ groupId, note })) : [],
      members,
    };
  }

  private load(configId: number, sid: number, settings: RankSettings): void {
    const st: VsState = { configId, sid, settings, timer: null, inFlight: false, lastTickAt: null, lastError: null, groupErrors: new Map() };
    const intervalMs = Number(process.env.RANK_TICK_MS) > 0 ? Number(process.env.RANK_TICK_MS) : settings.intervalSec * 1000;
    st.timer = setInterval(() => void this.tick(st), intervalMs);
    st.timer.unref?.();
    this.vs.set(keyOf(configId, sid), st);
    void this.tick(st);
  }

  /** One reading of the client list; a tick still running when the next is due makes that one skip. */
  async tick(st: VsState): Promise<void> {
    if (st.inFlight || this.vs.get(keyOf(st.configId, st.sid)) !== st) return;
    st.inFlight = true;
    try {
      await this.runTick(st);
      if (st.lastError) console.log(`[RankSystem] ${st.configId}/${st.sid}: reading the client list works again`);
      st.lastError = null;
    } catch (err) {
      // The connection was deleted (its rank row went by cascade): this timer has nothing left to do.
      if (err instanceof ConnectionUnavailableError && !(await this.deps.prisma.rankSystem.count({ where: { serverConfigId: st.configId, sid: st.sid, enabled: true } }).catch(() => 1))) {
        if (st.timer) clearInterval(st.timer);
        this.vs.delete(keyOf(st.configId, st.sid));
        return;
      }
      const note = err instanceof ConnectionUnavailableError ? 'the connection is not active' : err instanceof Error ? err.message : String(err);
      if (st.lastError?.note !== note) console.warn(`[RankSystem] ${st.configId}/${st.sid}: tick failed: ${note}`);
      st.lastError = { at: new Date(), note };
    } finally {
      st.inFlight = false;
    }
  }

  private async runTick(st: VsState): Promise<void> {
    const { prisma } = this.deps;
    const { configId, sid, settings: s } = st;
    const client = this.deps.pool.getBotClient(configId);
    const list = rows(await client.execute(sid, 'clientlist', CLIENTLIST_FLAGS));
    const nowMs = Date.now();
    const now = new Date(nowMs);
    st.lastTickAt = now;
    const seen = mergeSeen(list, s);
    if (!seen.length) return;

    const members = await prisma.rankMember.findMany({ where: { serverConfigId: configId, sid, cldbid: { in: seen.map((c) => c.cldbid) } } });
    const byDbid = new Map(members.map((m) => [m.cldbid, m]));
    const ops: any[] = [];
    const promotions: Array<{ cldbid: number; nickname: string; groups: number[]; seconds: number }> = [];

    for (const c of seen) {
      let m = byDbid.get(c.cldbid) ?? null;
      let reset = false;
      if (m && m.uid && m.uid !== c.uid) {
        reset = true;
        // TeamSpeak handed this database id to another identity: the old time is not theirs.
        ops.push(prisma.rankAdjustment.create({ data: { serverConfigId: configId, sid, cldbid: c.cldbid, deltaSeconds: -m.seconds, source: 'identity-changed', reason: `was ${m.uid}`, username: 'system' } }));
        console.log(`[RankSystem] ${configId}/${sid}: cldbid ${c.cldbid} now belongs to another identity, its time starts again`);
        m = { ...m, seconds: 0, activeSeconds: 0, lastSeenAt: null, lastActiveAt: null, decayedAt: null, dailyBonusAt: null, streakDays: 0, streakDayAt: null };
      }
      if (!m && c.excluded) continue; // nothing to keep for someone who never counts
      const counts = c.active && !c.excluded;
      const credit = counts ? creditSeconds(nowMs, m?.lastSeenAt?.getTime() ?? null, s.intervalSec) : 0;
      let added = credit * factorFor(c.groups, s.multipliers) * channelFactor(c.cid, s.channelMultipliers);

      // Bonus rules (stage 3): on the first active sighting of a day, the daily bonus and the streak.
      let dailyBonusAt = m?.dailyBonusAt ?? null;
      let streakDays = m?.streakDays ?? 0;
      let streakDayAt = m?.streakDayAt ?? null;
      const roll = counts ? dayRollover(nowMs, { dailyBonusAt, streakDays, streakDayAt }, s) : null;
      if (roll) {
        streakDays = roll.streakDays;
        streakDayAt = now;
        if (roll.daily) dailyBonusAt = now;
        const wanted = (roll.daily ? s.dailyBonusHours : 0) + (roll.streak ? s.streakBonusHours : 0);
        const given = wanted > 0 ? bonusAllowed(wanted, await this.bonusUsedToday(configId, sid, c.cldbid, nowMs), s.bonusCapHours) : 0;
        if (given > 0) {
          added += given * 3600;
          const why = [roll.daily && 'daily bonus', roll.streak && `streak of ${roll.streakDays} days`].filter(Boolean).join(' + ');
          ops.push(prisma.rankAdjustment.create({ data: {
            serverConfigId: configId, sid, cldbid: c.cldbid, deltaSeconds: given * 3600, source: 'bonus',
            reason: given < wanted ? `${why} (cut to the daily limit)` : why, username: 'system', createdAt: now,
          } }));
        }
      }
      const seconds = (m?.seconds ?? 0) + added;
      const fields = {
        uid: c.uid,
        nickname: c.nickname,
        excluded: c.excluded,
        lastSeenAt: now,
        lastActiveAt: counts ? now : (m?.lastActiveAt ?? null),
        decayedAt: m?.decayedAt ?? null,
        dailyBonusAt,
        streakDays,
        streakDayAt,
      };
      // Added on top of what is stored, not written as a total: a correction or a flow bonus that lands
      // between this tick's read and its write is kept. Only a new identity on the id starts from 0.
      ops.push(prisma.rankMember.upsert({
        where: { serverConfigId_sid_cldbid: { serverConfigId: configId, sid, cldbid: c.cldbid } },
        create: { serverConfigId: configId, sid, cldbid: c.cldbid, ...fields, seconds, activeSeconds: credit },
        update: reset
          ? { ...fields, seconds, activeSeconds: credit }
          : { ...fields, seconds: { increment: added }, activeSeconds: { increment: credit } },
      }));
      if (!c.excluded && s.tiers.length) promotions.push({ cldbid: c.cldbid, nickname: c.nickname, groups: c.groups, seconds });
    }
    if (ops.length) await prisma.$transaction(ops);
    await this.applyTiers(st, client, promotions);
  }

  private async applyTiers(st: VsState, client: WebQueryClient, list: Array<{ cldbid: number; nickname: string; groups: number[]; seconds: number }>): Promise<void> {
    const { configId, sid, settings: s } = st;
    const plans = list
      .map((c) => ({ c, target: rankTierIndex(c.seconds, s.tiers) }))
      .map(({ c, target }) => ({ c, target, ch: tierChanges(c.groups, s.tiers, target, s.removeLowerTiers, new Set(), new Set(st.groupErrors.keys())) }))
      .filter((p) => p.ch.add.length || p.ch.remove.length);
    if (!plans.length) return;
    const keep = await this.temporaryGroups(configId, sid, plans.filter((p) => p.ch.remove.length).map((p) => p.c.cldbid));
    for (const { c, target, ch } of plans) {
      const kept = keep.get(c.cldbid);
      const remove = kept ? ch.remove.filter((g) => !kept.has(g)) : ch.remove;
      for (const sgid of ch.add) {
        if (!(await this.groupCall(st, client, 'servergroupaddclient', sgid, c.cldbid))) return;
        console.log(`[RankSystem] ${configId}/${sid}: ${c.nickname} (cldbid ${c.cldbid}) reached tier ${target + 1} (${(c.seconds / 3600).toFixed(2)} h): group ${sgid} given`);
      }
      for (const sgid of remove) {
        if (!(await this.groupCall(st, client, 'servergroupdelclient', sgid, c.cldbid))) return;
        console.log(`[RankSystem] ${configId}/${sid}: ${c.nickname} (cldbid ${c.cldbid}): lower tier group ${sgid} taken away`);
      }
    }
  }

  /**
   * After a manual correction: the client's tier groups as its new time says, online or offline - also
   * DOWN (an admin decided it; a tick only ever removes lower tiers). Nothing happens while the rank
   * system is off, for a client in an excluded group, or when the database entry now belongs to another
   * identity. Returns what was changed.
   */
  async syncMember(configId: number, sid: number, cldbid: number): Promise<{ added: number[]; removed: number[] } | null> {
    const st = this.vs.get(keyOf(configId, sid));
    if (!st || !st.settings.tiers.length) return null;
    const m = await this.deps.prisma.rankMember.findUnique({ where: { serverConfigId_sid_cldbid: { serverConfigId: configId, sid, cldbid } } });
    if (!m || m.excluded) return null;
    const client = this.deps.pool.getBotClient(configId);
    let info: any;
    try {
      [info] = rows(await client.execute(sid, 'clientdbinfo', { cldbid }));
    } catch (err) {
      if (err instanceof TSApiError && err.code === 512) return null; // no longer in TeamSpeak's client database: no groups to change
      throw err;
    }
    if (m.uid && info?.client_unique_identifier !== m.uid) return null;
    const groups = rows(await client.execute(sid, 'servergroupsbyclientid', { cldbid })).map((g: any) => Number(g.sgid));
    if (groups.some((g) => st.settings.excludeGroupIds.includes(g))) return null;
    const keep = (await this.temporaryGroups(configId, sid, [cldbid])).get(cldbid) ?? new Set<number>();
    const ch = correctionChanges(groups, st.settings.tiers, rankTierIndex(m.seconds, st.settings.tiers), keep, new Set(st.groupErrors.keys()));
    for (const sgid of ch.add) await this.groupCall(st, client, 'servergroupaddclient', sgid, cldbid);
    for (const sgid of ch.remove) await this.groupCall(st, client, 'servergroupdelclient', sgid, cldbid);
    if (ch.add.length || ch.remove.length) console.log(`[RankSystem] ${configId}/${sid}: correction for cldbid ${cldbid}: added [${ch.add}] removed [${ch.remove}]`);
    return { added: ch.add, removed: ch.remove };
  }

  /** After an import (#706): the tier groups of many clients, one after the other. Never throws; without TeamSpeak the rest waits for the next tick. */
  async syncMembers(configId: number, sid: number, cldbids: number[]): Promise<void> {
    for (const [i, cldbid] of cldbids.entries()) {
      try { await this.syncMember(configId, sid, cldbid); } catch (err) {
        console.warn(`[RankSystem] ${configId}/${sid}: groups after an import for cldbid ${cldbid} not changed: ${err instanceof Error ? err.message : err}`);
        if (err instanceof ConnectionUnavailableError || (err instanceof TSApiError && err.code === -1)) {
          console.warn(`[RankSystem] ${configId}/${sid}: TeamSpeak does not answer, ${cldbids.length - i - 1} more clients of the import keep their groups for now`);
          return;
        }
      }
    }
  }

  /** Bonus seconds a client was given today (daily, streak and flow bonuses; take-aways do not count back). */
  private async bonusUsedToday(configId: number, sid: number, cldbid: number, nowMs: number): Promise<number> {
    const r = await this.deps.prisma.rankAdjustment.aggregate({
      _sum: { deltaSeconds: true },
      where: { serverConfigId: configId, sid, cldbid, source: 'bonus', deltaSeconds: { gt: 0 }, createdAt: { gte: new Date(dayStart(nowMs)) } },
    });
    return r._sum.deltaSeconds ?? 0;
  }

  /**
   * The flow node "Give Rank Time" (stage 3): hours for one client, negative to take time away (never
   * below 0). Only while the rank system runs; positive hours are cut to the daily bonus limit. A client
   * the rank system has not seen yet is added (its identity read from TeamSpeak). The tier groups follow
   * at once, like after a correction.
   */
  async giveBonus(configId: number, sid: number, cldbid: number, hours: number, reason: string, by: string, nowMs = Date.now()): Promise<RankBonusOutcome> {
    const { prisma } = this.deps;
    const st = this.vs.get(keyOf(configId, sid));
    if (!st) return { result: 'off', hours: 0 };
    let m = await prisma.rankMember.findUnique({ where: { serverConfigId_sid_cldbid: { serverConfigId: configId, sid, cldbid } } });
    if (m?.excluded) return { result: 'excluded', hours: 0 };
    if (!m) {
      let info: any;
      try {
        [info] = rows(await this.deps.pool.getBotClient(configId).execute(sid, 'clientdbinfo', { cldbid }));
      } catch (err) {
        if (err instanceof TSApiError && err.code === 512) return { result: 'unknown', hours: 0 };
        throw err;
      }
      m = await prisma.rankMember.create({ data: { serverConfigId: configId, sid, cldbid, uid: info?.client_unique_identifier ?? null, nickname: String(info?.client_nickname ?? '') } });
    }
    const allowed = hours > 0 ? bonusAllowed(hours, await this.bonusUsedToday(configId, sid, cldbid, nowMs), st.settings.bonusCapHours) : hours;
    const seconds = Math.max(0, m.seconds + allowed * 3600);
    const delta = seconds - m.seconds;
    if (delta !== 0) {
      await prisma.$transaction([
        prisma.rankMember.update({ where: { id: m.id }, data: { seconds } }),
        prisma.rankAdjustment.create({ data: { serverConfigId: configId, sid, cldbid, deltaSeconds: delta, source: 'bonus', reason: `${by}: ${reason}`.slice(0, 300), username: 'flow', createdAt: new Date(nowMs) } }),
      ]);
      try { await this.syncMember(configId, sid, cldbid); } catch (err) {
        console.warn(`[RankSystem] ${configId}/${sid}: groups after a bonus for cldbid ${cldbid} not changed: ${err instanceof Error ? err.message : err}`);
      }
    }
    return { result: hours > 0 && allowed < hours ? 'capped' : 'ok', hours: delta / 3600 };
  }

  /** Running temporary memberships (R13) per database id: the rank system never takes those away. */
  private async temporaryGroups(configId: number, sid: number, cldbids: number[]): Promise<Map<number, Set<number>>> {
    const out = new Map<number, Set<number>>();
    if (!cldbids.length) return out;
    const open = await this.deps.prisma.temporaryServerGroup.findMany({
      where: { serverConfigId: configId, sid, cldbid: { in: cldbids }, state: { in: [...TEMP_GROUP_OPEN_STATES] } },
      select: { cldbid: true, sgid: true },
    });
    for (const r of open) (out.get(r.cldbid) ?? out.set(r.cldbid, new Set()).get(r.cldbid)!).add(r.sgid);
    return out;
  }

  /** One group change; false when the connection is gone (the rest waits for the next tick). */
  private async groupCall(st: VsState, client: WebQueryClient, cmd: 'servergroupaddclient' | 'servergroupdelclient', sgid: number, cldbid: number): Promise<boolean> {
    try {
      await client.execute(st.sid, cmd, { sgid, cldbid });
      return true;
    } catch (err) {
      if (err instanceof ConnectionUnavailableError || (err instanceof TSApiError && err.code === -1)) throw err;
      const e = groupErrorNote(err);
      if (!e) return true;
      if (e.stop) {
        if (!st.groupErrors.has(sgid)) console.warn(`[RankSystem] ${st.configId}/${st.sid}: group ${sgid} refused, not tried again until the settings are saved: ${e.note}`);
        st.groupErrors.set(sgid, e.note);
      } else {
        console.warn(`[RankSystem] ${st.configId}/${st.sid}: ${cmd} sgid=${sgid} cldbid=${cldbid} failed: ${e.note}`);
      }
      return true;
    }
  }

  /** Members without active time for decayDays drop one tier (his decision 6); offline changes check the identity first. */
  async decayPass(nowMs = Date.now()): Promise<number> {
    if (this.decayRunning) return 0;
    this.decayRunning = true;
    let dropped = 0;
    try {
      for (const st of this.vs.values()) {
        const s = st.settings;
        if (s.decayDays <= 0 || !s.tiers.length) continue;
        const candidates = await this.deps.prisma.rankMember.findMany({
          where: { serverConfigId: st.configId, sid: st.sid, excluded: false, uid: { not: null }, seconds: { gte: s.tiers[0].hours * 3600 } },
        });
        const due = candidates.filter((m) => decayDue(nowMs, s.decayDays, m.lastActiveAt, m.decayedAt, m.createdAt));
        if (!due.length) continue;
        let client: WebQueryClient;
        try { client = this.deps.pool.getBotClient(st.configId); } catch { continue; }
        const keep = await this.temporaryGroups(st.configId, st.sid, due.map((m) => m.cldbid));
        for (const m of due) {
          const step = decayStep(m.seconds, s.tiers);
          if (!step) continue;
          try {
            const [info] = rows(await client.execute(st.sid, 'clientdbinfo', { cldbid: m.cldbid }));
            if (info?.client_unique_identifier !== m.uid) continue; // another identity on this id: leave it
          } catch (err) {
            if (err instanceof TSApiError && err.code === 512) continue; // database entry gone
            console.warn(`[RankSystem] ${st.configId}/${st.sid}: decay check of cldbid ${m.cldbid} failed: ${err instanceof Error ? err.message : err}`);
            break;
          }
          const fromGroup = s.tiers[step.from].groupId;
          if (!keep.get(m.cldbid)?.has(fromGroup)) await this.groupCall(st, client, 'servergroupdelclient', fromGroup, m.cldbid).catch(() => false);
          if (step.to >= 0) await this.groupCall(st, client, 'servergroupaddclient', s.tiers[step.to].groupId, m.cldbid).catch(() => false);
          const at = new Date(nowMs);
          await this.deps.prisma.$transaction([
            this.deps.prisma.rankMember.update({ where: { id: m.id }, data: { seconds: step.seconds, decayedAt: at } }),
            this.deps.prisma.rankAdjustment.create({ data: { serverConfigId: st.configId, sid: st.sid, cldbid: m.cldbid, deltaSeconds: step.seconds - m.seconds, source: 'decay', reason: `${s.decayDays} days without active time`, username: 'system', createdAt: at } }),
          ]);
          dropped++;
          console.log(`[RankSystem] ${st.configId}/${st.sid}: ${m.nickname} (cldbid ${m.cldbid}) dropped from tier ${step.from + 1} to ${step.to + 1} after ${s.decayDays} days without active time`);
        }
      }
    } catch (err) {
      console.warn(`[RankSystem] Decay pass failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      this.decayRunning = false;
    }
    return dropped;
  }
}
