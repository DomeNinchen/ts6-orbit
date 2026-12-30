import type { ServerTemplateApplyRequest, ServerTemplateApplyResult } from '@ts6/common';
import type { ServerTarget } from '@/hooks/use-server-targets';

export interface DeployJob { target: ServerTarget; request: ServerTemplateApplyRequest }
export interface DeployStep extends DeployJob {
  status: 'waiting' | 'running' | 'done' | 'failed';
  result?: ServerTemplateApplyResult;
  error?: unknown;
}

export const targetName = ({ connection, name }: ServerTarget) => `${connection} / ${name}`;
export const errorCode = (error: any): unknown => error?.response?.data?.code;
export const isPackageChanged = (error: unknown) => errorCode(error) === 'PACKAGE_CHANGED';

/** Done only when TeamSpeak refused none of it: a group that came without some of its permissions is not. */
export function shownStatus({ status, result: r }: Pick<DeployStep, 'status' | 'result'>): DeployStep['status'] | 'partly' {
  const partly = r && (r.stopped || r.outcomes.some((o) => o.permFailures?.length) || [...r.outcomes, ...r.changes, ...r.flows, ...r.musicBots].some((o) => o.status === 'failed'));
  return partly ? 'partly' : status;
}

/**
 * One job after another; `show` gets all of them at every change. One that fails does not stop the next, except when what is
 * deployed was changed meanwhile: then every other one would be refused as well.
 */
export async function runJobs(jobs: DeployJob[], send: (job: DeployJob) => Promise<ServerTemplateApplyResult>, show: (steps: DeployStep[]) => void): Promise<DeployStep[]> {
  let steps = jobs.map((job): DeployStep => ({ ...job, status: 'waiting' }));
  const set = (at: number, change: Partial<DeployStep>) => {
    steps = steps.map((s, i) => (i === at ? { ...s, ...change } : s));
    show(steps);
  };
  for (const [i, job] of jobs.entries()) {
    set(i, { status: 'running' });
    try {
      set(i, { status: 'done', result: await send(job) });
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
