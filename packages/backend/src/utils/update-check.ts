import fs from 'fs';
import path from 'path';
import { compareVersions, type ComponentVersionStatus, type UpdateCheckResult } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { getGithubToken } from './github-token.js';
import { AppError, toCheckFailure } from '../middleware/error-handler.js';

/**
 * Periodically compares this deployment's independently-versioned components
 * (backend, sidecar - frontend reports its own current version client-side
 * and only needs `latest` from here) against what's on GitHub's `main`
 * branch, so the WebUI can show an "update available" notice without the
 * admin needing to remember to check. Notify-only - nothing here ever runs
 * `git pull` or touches Docker; it just reads three small files from a
 * public repo via GitHub's Contents API - authenticated (5000/hour) if a
 * token is configured in Settings, unauthenticated (60/hour) otherwise.
 */

const REPO = 'DomeNinchen/ts6-orbit';
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6h - three small GitHub reads per tick
const GITHUB_FETCH_TIMEOUT_MS = 15000;
const SIDECAR_FETCH_TIMEOUT_MS = 5000;

// On-demand rechecks (Settings -> Update Status -> "Recheck Now") only need
// throttling when running unauthenticated: each check costs 3 GitHub
// requests, and the unauthenticated budget is 60/hour total, so 20/hour is
// the most this feature can use on its own without risking exhausting it
// (as happened before this limit existed). With a token configured the
// budget is 5000/hour, more than enough to not need throttling here.
const UNAUTHENTICATED_RECHECK_LIMIT_PER_HOUR = 20;
let recheckTimestamps: number[] = [];

let prismaRef: PrismaClient | null = null;

let cached: UpdateCheckResult = {
  backend: { current: null, latest: null, updateAvailable: false },
  sidecar: { current: null, latest: null, updateAvailable: false },
  frontendLatest: null,
  checkedAt: null,
  failure: null,
};

async function fetchWithTimeout(url: string, timeoutMs: number, extraHeaders: Record<string, string> = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'ts6-orbit-update-check', ...extraHeaders },
    });
  } finally {
    clearTimeout(timer);
  }
}

export function readOwnVersion(): string | null {
  try {
    const raw = fs.readFileSync(path.resolve('package.json'), 'utf-8');
    const parsed = JSON.parse(raw);
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    return null;
  }
}

const PACKAGE_VERSION = /"version"\s*:\s*"([^"]+)"/;
/** The sidecar is a plain Go binary with no package.json - its version lives in a small dedicated const instead (see packages/sidecar/version.go). */
const SIDECAR_VERSION = /Version\s*=\s*"([^"]+)"/;

/** Reads a version out of a file on GitHub's main branch; throws with the reason when that does not work. */
export async function fetchLatestVersion(repoPath: string, pattern: RegExp, token: string | null): Promise<string> {
  let res: Response;
  try {
    const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
    res = await fetchWithTimeout(`https://api.github.com/repos/${REPO}/contents/${repoPath}?ref=main`, GITHUB_FETCH_TIMEOUT_MS, headers);
  } catch (err: any) {
    throw new AppError(502, 'GitHub could not be reached', err?.name === 'AbortError' ? 'timeout' : (err?.cause?.code ?? err?.message), 'GITHUB_UNREACHABLE');
  }
  if (res.status === 401) throw new AppError(502, 'GitHub rejected the saved token', undefined, 'GITHUB_TOKEN_REJECTED');
  if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) {
    throw new AppError(502, "GitHub's request limit for this address is used up", undefined, 'GITHUB_RATE_LIMIT');
  }
  if (!res.ok) throw new AppError(502, 'GitHub did not deliver the versions', `HTTP ${res.status}`, 'GITHUB_FAILED');
  const body = (await res.json().catch(() => null)) as { content?: string } | null;
  const version = pattern.exec(Buffer.from(body?.content ?? '', 'base64').toString('utf-8'))?.[1];
  if (!version) throw new AppError(502, 'GitHub did not deliver the versions', `no version in ${repoPath}`, 'GITHUB_FAILED');
  return version;
}

/** Asks the sidecar what it's actually running right now, rather than assuming it matches whatever backend/frontend were last rebuilt with. */
export async function fetchRunningSidecarVersion(): Promise<string | null> {
  const sidecarUrl = process.env.SIDECAR_URL;
  if (!sidecarUrl) return null;
  try {
    const res = await fetchWithTimeout(`${sidecarUrl}/version`, SIDECAR_FETCH_TIMEOUT_MS);
    if (!res.ok) return null;
    const body = (await res.json()) as { version?: string };
    return body.version ?? null;
  } catch {
    return null;
  }
}

function toStatus(current: string | null, latest: string | null): ComponentVersionStatus {
  return {
    current,
    latest,
    updateAvailable: !!(current && latest && compareVersions(latest, current) > 0),
  };
}

async function runCheck(): Promise<void> {
  const token = prismaRef ? await getGithubToken(prismaRef) : null;
  // What GitHub said last stays when it cannot be read now: a known update does not vanish with the network
  let latest = { backend: cached.backend.latest, frontend: cached.frontendLatest, sidecar: cached.sidecar.latest };
  let { checkedAt } = cached;
  let failure: UpdateCheckResult['failure'] = null;
  const [runningSidecar] = await Promise.all([
    fetchRunningSidecarVersion(),
    Promise.all([
      fetchLatestVersion('packages/backend/package.json', PACKAGE_VERSION, token),
      fetchLatestVersion('packages/frontend/package.json', PACKAGE_VERSION, token),
      fetchLatestVersion('packages/sidecar/version.go', SIDECAR_VERSION, token),
    ]).then(([backend, frontend, sidecar]) => {
      latest = { backend, frontend, sidecar };
      checkedAt = new Date().toISOString();
    }, (err) => { failure = toCheckFailure(err); }),
  ]);

  cached = {
    backend: toStatus(readOwnVersion(), latest.backend),
    sidecar: toStatus(runningSidecar, latest.sidecar),
    frontendLatest: latest.frontend,
    checkedAt,
    failure,
  };
}

export function getCachedUpdateCheck(): UpdateCheckResult {
  return cached;
}

let inFlight: Promise<void> | null = null;

/** On-demand recheck (e.g. a "Recheck now" button in Settings) - reuses an already-running check instead of firing a second one in parallel. Throws when GitHub could not be read. */
export async function forceUpdateCheck(): Promise<UpdateCheckResult> {
  const hasToken = !!(prismaRef && (await getGithubToken(prismaRef)));
  if (!hasToken) {
    const now = Date.now();
    recheckTimestamps = recheckTimestamps.filter((t) => now - t < 60 * 60 * 1000);
    if (recheckTimestamps.length >= UNAUTHENTICATED_RECHECK_LIMIT_PER_HOUR) {
      throw new AppError(429, 'Too many recheck requests without a GitHub token configured. Add one in Settings for a much higher limit, or wait before trying again.');
    }
    recheckTimestamps.push(now);
  }

  if (!inFlight) {
    inFlight = runCheck().finally(() => { inFlight = null; });
  }
  await inFlight;
  if (cached.failure) throw new AppError(502, cached.failure.error, cached.failure.details, cached.failure.code);
  return cached;
}

export function startUpdateChecker(prisma: PrismaClient): void {
  prismaRef = prisma;
  runCheck().catch(() => {}); // best-effort initial check right at startup
  setInterval(() => {
    runCheck().catch(() => {});
  }, CHECK_INTERVAL_MS);
}
