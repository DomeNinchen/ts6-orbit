import type { Ban } from '../types/teamspeak.js';
import type { ClientDbBanTarget, ClientDbProfile } from '../types/client-database.js';

// Ban rules exactly as a real TeamSpeak 6 server evaluates them, verified live (6.0.0-beta13.1):
//  - `name` and `ip` are regular expressions that must match the WHOLE value - a bare substring
//    such as `Bad` does not ban "VeryBad" - and they match case-insensitively.
//  - `uid` is compared for equality.
//  - A rule that sets several fields only matches when EVERY one of them matches.
// The Client Database page uses this both to build rules from a profile (so a ban hits exactly that
// profile) and to highlight profiles a rule already covers.

/** Makes `text` match itself literally inside a ban regex. */
export function escapeBanRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The value a ban of the given kind carries for this profile, or '' when there is nothing to ban
 * (a profile without a known IP, say). Names and IPs become exact, anchored, escaped patterns.
 */
export function banRuleValue(
  target: ClientDbBanTarget,
  profile: Pick<ClientDbProfile, 'uid' | 'nickname' | 'lastIp'>,
): string {
  switch (target) {
    case 'uid':
      return profile.uid;
    case 'name':
      return profile.nickname ? `^${escapeBanRegex(profile.nickname)}$` : '';
    case 'ip':
      return profile.lastIp ? `^${escapeBanRegex(profile.lastIp)}$` : '';
  }
}

/** Turns one raw `banlist` row (all values are strings) into a typed rule. */
export function toBan(row: Record<string, string>): Ban {
  const num = (v: string | undefined) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    banid: num(row.banid),
    ip: row.ip ?? '',
    name: row.name ?? '',
    uid: row.uid ?? '',
    mytsid: row.mytsid ?? '',
    lastnickname: row.lastnickname ?? '',
    created: num(row.created),
    duration: num(row.duration),
    invokername: row.invokername ?? '',
    invokercldbid: num(row.invokercldbid),
    invokeruid: row.invokeruid ?? '',
    reason: row.reason ?? '',
    enforcements: num(row.enforcements),
  };
}

/** A rule with `duration` 0 never expires; otherwise it ends `duration` seconds after `created`. */
export function isBanActive(rule: Pick<Ban, 'created' | 'duration'>, nowSec = Math.floor(Date.now() / 1000)): boolean {
  return rule.duration === 0 || rule.created + rule.duration > nowSec;
}

type BanProfile = Pick<ClientDbProfile, 'uid' | 'nickname' | 'lastIp'>;

/** undefined = the rule has no such field; null = the field is not a valid pattern, so the rule can never match. */
function compilePattern(pattern: string): RegExp | null | undefined {
  if (pattern === '') return undefined;
  try {
    return new RegExp(`^(?:${pattern})$`, 'i');
  } catch {
    return null;
  }
}

/** Tells for a rule whether it covers a profile. Same "all set fields must match" rule as TeamSpeak. */
function compileRule(rule: Ban): (profile: BanProfile) => boolean {
  const ip = compilePattern(rule.ip);
  const name = compilePattern(rule.name);
  return (profile) => {
    if (rule.uid !== '' && rule.uid !== profile.uid) return false;
    if (ip !== undefined && !(ip && profile.lastIp !== '' && ip.test(profile.lastIp))) return false;
    if (name !== undefined && !name?.test(profile.nickname)) return false;
    return true;
  };
}

// A comparison has a time limit, and JavaScript cannot stop one from the inside. So the patterns run in
// a worker, which `checkBans` ends when it falls silent.

/** What the worker gets. */
export interface BanJob {
  rules: Ban[];
  profiles: BanProfile[];
}

/** The worker goes through the rules in their order; the very first answer only says that it is up. */
export interface BanAnswer {
  /** Positions of profiles that the current rule covers. */
  covered: number[];
  /** The current rule is through, or its pattern ended with an error. */
  rule?: 'done' | 'failed';
}

/** Starts a worker that hands the job to `runBanJob`, and returns how to end it at once. */
export type StartBanWorker = (job: BanJob, onAnswer: (answer: BanAnswer) => void, onError: (err: Error) => void) => () => void;

/** One answer stands for this many profiles, so that a long list of them does not look like a slow pattern. */
const PROFILES_PER_ANSWER = 1000;
const TICK_MS = 50;
/** Silent for this many ticks = 0.1 to 0.15 seconds. */
const SILENT_TICKS = 3;
/** After this many rules that cannot be checked the rest is not tried any more. */
const MAX_UNCHECKED = 5;
/** Patterns just below the limit add up as well; no real list comes near this. */
const CHECK_LIMIT_MS = 30_000;

/** The worker's side. */
export function runBanJob({ rules, profiles }: BanJob, answer: (answer: BanAnswer) => void): void {
  answer({ covered: [] });
  for (const rule of rules) {
    try {
      const covers = compileRule(rule);
      for (let from = 0; from < profiles.length; from += PROFILES_PER_ANSWER) {
        const covered: number[] = [];
        const end = Math.min(from + PROFILES_PER_ANSWER, profiles.length);
        for (let i = from; i < end; i++) if (covers(profiles[i])) covered.push(i);
        answer({ covered, rule: end === profiles.length ? 'done' : undefined });
      }
    } catch {
      // A pattern can also need more memory than a comparison may have ("Maximum call stack size exceeded").
      answer({ covered: [], rule: 'failed' });
    }
  }
}

export interface BanCheckResult {
  /** For each profile the active rules that cover it. */
  matches: Ban[][];
  /** Rules whose pattern takes too long or too much memory; whether they cover somebody is not known. */
  unchecked: Ban[];
  /** Rules that were not tried at all: the ones before them took too long, or see `error`. */
  untried: Ban[];
  /** No worker started; `matches` then only holds what was known before. */
  error?: Error;
}

// The timers of the browser and of Node; this package has the types of neither.
declare function setInterval(tick: () => void, ms: number): unknown;
declare function clearInterval(timer: unknown): void;

/**
 * Which active ban rules cover which profiles. What is not through at `until` (as Date.now() counts) is left untried.
 * `stop` ends the check; its result then never comes.
 */
export function checkBans(
  rules: Ban[], profiles: BanProfile[], startWorker: StartBanWorker, until = Date.now() + CHECK_LIMIT_MS,
): { result: Promise<BanCheckResult>; stop: () => void } {
  const matches: Ban[][] = profiles.map(() => []);
  const unchecked: Ban[] = [];
  const byUid = new Map<string, Ban[]>();
  const withPattern: Ban[] = [];
  for (const rule of rules) {
    // Profiles carry no myTeamSpeak id, so only the server can decide about a rule that names one.
    if (!isBanActive(rule) || rule.mytsid !== '') continue;
    if (rule.ip !== '' || rule.name !== '') withPattern.push(rule);
    else if (rule.uid !== '') byUid.set(rule.uid, [...(byUid.get(rule.uid) ?? []), rule]);
  }
  profiles.forEach((p, i) => matches[i].push(...(byUid.get(p.uid) ?? [])));

  const values = profiles.map(({ uid, nickname, lastIp }) => ({ uid, nickname, lastIp }));
  let stop = () => {};
  const result = new Promise<BanCheckResult>((resolve) => {
    /** Checks these rules with a new worker, or ends the whole check when there is nothing more to do. */
    const run = (queue: Ban[]) => {
      if (queue.length === 0 || profiles.length === 0 || unchecked.length >= MAX_UNCHECKED || Date.now() >= until) {
        resolve({ matches, unchecked, untried: profiles.length === 0 ? [] : queue });
        return;
      }
      let current = 0;
      let up = false;
      let silent = 0;
      let ended = false;
      const goOn = () => {
        stop();
        run(queue.slice(current));
      };
      const giveUpRule = () => {
        unchecked.push(queue[current++]);
        goOn();
      };
      let endWorker: () => void;
      try {
        endWorker = startWorker({ rules: queue, profiles: values }, ({ covered, rule }) => {
          if (ended) return;
          up = true;
          silent = 0;
          for (const i of covered) matches[i].push(queue[current]);
          if (rule === 'failed') unchecked.push(queue[current]);
          if (rule) current++;
          if (current === queue.length || unchecked.length >= MAX_UNCHECKED) goOn();
        }, (err) => {
          if (ended) return;
          if (up) {
            giveUpRule();
          } else {
            stop();
            resolve({ matches, unchecked, untried: queue, error: err });
          }
        });
      } catch (err: any) {
        resolve({ matches, unchecked, untried: queue, error: err });
        return;
      }
      // Several ticks instead of one timeout: after a pause on this side the first tick comes before the answers that are waiting.
      const timer = setInterval(() => {
        if (Date.now() >= until) goOn();
        else if (up && ++silent >= SILENT_TICKS) giveUpRule();
      }, TICK_MS);
      stop = () => {
        ended = true;
        clearInterval(timer);
        endWorker();
      };
    };
    run(withPattern);
  });
  return { result, stop: () => stop() };
}
