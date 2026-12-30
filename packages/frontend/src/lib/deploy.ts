import type { ServerCleanupRequest, ServerCleanupResult, ServerTemplateApplyRequest, ServerTemplateApplyResult } from '@ts6/common';
import type { ServerTarget } from '@/hooks/use-server-targets';

export interface DeployJob {
  target: ServerTarget;
  request: ServerTemplateApplyRequest;
  /** Clears the server before; in a check it only lists. */
  clear?: ServerCleanupRequest;
}
export interface DeployStep extends DeployJob {
  status: 'waiting' | 'running' | 'done' | 'failed';
  cleared?: ServerCleanupResult;
  result?: ServerTemplateApplyResult;
  error?: unknown;
}

export const targetName = ({ connection, name }: ServerTarget) => `${connection} / ${name}`;
export const errorCode = (error: any): unknown => error?.response?.data?.code;
/** The manager itself refused it. Otherwise nobody knows whether it still works on it: no answer in time, or a proxy answered. */
export const isRefused = (error: any): boolean => error?.response?.data?.error !== undefined || errorCode(error) !== undefined;
export const isPackageChanged = (error: unknown) => errorCode(error) === 'PACKAGE_CHANGED';

type Cleared = (result: ServerCleanupResult) => void;
interface Api {
  cleanup: (configId: number, sid: number, body: ServerCleanupRequest) => Promise<ServerCleanupResult>;
  applyTemplate: (configId: number, sid: number, body: ServerTemplateApplyRequest) => Promise<ServerTemplateApplyResult>;
}

/** Looks like a refusal of the backend, so that the page names its reason the same way. */
const refusal = (code: string) => Object.assign(new Error(code), { response: { data: { code } } });

/** One server's part of a check or a run. Nothing is cleared before the deploy itself has been accepted, and nothing is deployed to a server that is only cleared in part. */
export async function deployTo(api: Api, { target: { configId, sid }, request, clear }: DeployJob, cleared: Cleared): Promise<ServerTemplateApplyResult> {
  if (!clear) return api.applyTemplate(configId, sid, request);
  const preview = { ...request, dryRun: true, afterCleanup: clear.scopes };
  if (request.dryRun) {
    cleared(await api.cleanup(configId, sid, clear));
    return api.applyTemplate(configId, sid, preview);
  }
  const { passwords } = await api.applyTemplate(configId, sid, preview);
  if (passwords.some((ref) => !request.channels?.some((ch) => ch.id === ref))) throw refusal('PASSWORDS_UNDECIDED');
  const result = await api.cleanup(configId, sid, clear);
  cleared(result);
  if (result.items.some((i) => i.status !== 'done')) throw refusal('CLEAR_INCOMPLETE');
  // The clean-up has just taken the backup of what was there.
  return { ...await api.applyTemplate(configId, sid, { ...request, skipBackup: true }), backup: result.backup };
}

/** Cleared as it was asked for, and then the deploy failed. */
export const isEmptied = ({ status, cleared }: Pick<DeployStep, 'status' | 'cleared'>): boolean => status === 'failed' && cleared?.dryRun === false && cleared.items.every((i) => i.status === 'done');

/** Done only when TeamSpeak refused none of it: a group that came without some of its permissions is not. */
export function shownStatus({ status, result: r }: Pick<DeployStep, 'status' | 'result'>): DeployStep['status'] | 'partly' {
  const partly = r && (r.stopped || r.outcomes.some((o) => o.permFailures?.length) || [...r.outcomes, ...r.changes, ...r.flows, ...r.musicBots].some((o) => o.status === 'failed'));
  return partly ? 'partly' : status;
}

/**
 * One job after another; `show` gets all of them at every change. One that fails does not stop the next, except when what is
 * deployed was changed meanwhile: then every other one would be refused as well.
 */
export async function runJobs(jobs: DeployJob[], send: (job: DeployJob, cleared: Cleared) => Promise<ServerTemplateApplyResult>, show: (steps: DeployStep[]) => void): Promise<DeployStep[]> {
  let steps = jobs.map((job): DeployStep => ({ ...job, status: 'waiting' }));
  const set = (at: number, change: Partial<DeployStep>) => {
    steps = steps.map((s, i) => (i === at ? { ...s, ...change } : s));
    show(steps);
  };
  for (const [i, job] of jobs.entries()) {
    set(i, { status: 'running' });
    try {
      set(i, { status: 'done', result: await send(job, (cleared) => set(i, { cleared })) });
    } catch (error) {
      set(i, { status: 'failed', error });
      if (!isPackageChanged(error)) continue;
      steps = steps.map((s) => (s.status === 'waiting' ? { ...s, status: 'failed', error } : s));
      show(steps);
      break;
    }
  }
  return steps;
}

/** While `work` runs the browser asks before the page is closed or loaded again, which would leave out the servers still to come. */
export async function holdPage<T>(work: () => Promise<T>): Promise<T> {
  const ask = (event: BeforeUnloadEvent) => event.preventDefault();
  window.addEventListener('beforeunload', ask);
  try { return await work(); } finally { window.removeEventListener('beforeunload', ask); }
}
