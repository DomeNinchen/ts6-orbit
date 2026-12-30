import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerCleanupResult, ServerTemplateApplyResult } from '@ts6/common';
import { deployTo, errorCode, isEmptied, isRefused, runJobs, shownStatus, type DeployJob, type DeployStep } from '../src/lib/deploy.ts';

const jobs = ['a', 'b', 'c'].map((key) => ({ target: { key }, request: {} }) as unknown as DeployJob);
const refused = (code: string) => Object.assign(new Error(code), { response: { data: { code } } });
const status = (steps: DeployStep[]) => steps.map((s) => s.status).join(' ');
const run = async (bad: string, code: string) => {
  const [shown, asked]: [string[], string[]] = [[], []];
  const steps = await runJobs(jobs, ({ target }) => {
    asked.push(target.key);
    return target.key === bad ? Promise.reject(refused(code)) : Promise.resolve({} as ServerTemplateApplyResult);
  }, (s) => shown.push(status(s)));
  return { steps, shown, asked };
};

test('runJobs: one after another, and a failed one does not stop the next', async () => {
  const { steps, shown, asked } = await run('b', 'BACKUP_FAILED');
  assert.deepEqual(asked, ['a', 'b', 'c']);
  assert.deepEqual(shown, ['running waiting waiting', 'done waiting waiting', 'done running waiting', 'done failed waiting', 'done failed running', 'done failed done']);
  assert.equal((steps[1].error as Error).message, 'BACKUP_FAILED');
});

test('runJobs: what was changed meanwhile goes to no further server', async () => {
  const { steps, shown, asked } = await run('b', 'PACKAGE_CHANGED');
  assert.deepEqual(asked, ['a', 'b']);
  assert.equal(shown.at(-1), 'done failed failed');
  assert.equal((steps[2].error as Error).message, 'PACKAGE_CHANGED', 'says why it was left out');
});

const clearing = async (dryRun: boolean, answer: { refuses?: boolean; status?: string; passwords?: number[] }) => {
  const sent: string[] = [];
  const api: Parameters<typeof deployTo>[0] = {
    cleanup: (_c, _s, body) => { sent.push(body.dryRun ? 'list' : 'clear'); return Promise.resolve({ items: [{ status: answer.status ?? 'done' }] } as ServerCleanupResult); },
    applyTemplate: (_c, _s, body) => {
      sent.push(body.dryRun ? `check after ${body.afterCleanup}` : `deploy${body.skipBackup ? '' : ' with backup'}`);
      return answer.refuses ? Promise.reject(refused('PACKAGE_CHANGED')) : Promise.resolve({ passwords: answer.passwords ?? [] } as unknown as ServerTemplateApplyResult);
    },
  };
  const job = { ...jobs[0], request: { dryRun }, clear: { scopes: ['channels'], dryRun } } as DeployJob;
  const error = await deployTo(api, job, () => sent.push('noted')).then(() => undefined, errorCode);
  return { sent: sent.join(', '), error };
};

test('deployTo: a server is only cleared when the deploy would go through, and only a cleared one gets it', async () => {
  assert.deepEqual(await clearing(true, {}), { sent: 'list, noted, check after channels', error: undefined });
  assert.deepEqual(await clearing(false, {}), { sent: 'check after channels, clear, noted, deploy', error: undefined });
  assert.deepEqual(await clearing(false, { refuses: true }), { sent: 'check after channels', error: 'PACKAGE_CHANGED' });
  assert.deepEqual(await clearing(false, { passwords: [7] }), { sent: 'check after channels', error: 'PASSWORDS_UNDECIDED' });
  assert.deepEqual(await clearing(false, { status: 'failed' }), { sent: 'check after channels, clear, noted', error: 'CLEAR_INCOMPLETE' });
});

test('isEmptied: only a server that was cleared completely and then got no deploy', () => {
  const of = (status: DeployStep['status'], dryRun: boolean, item: string) => isEmptied({ status, cleared: { dryRun, items: [{ status: item }] } as ServerCleanupResult });
  assert.deepEqual([of('failed', false, 'done'), of('done', false, 'done'), of('failed', true, 'ready'), of('failed', false, 'failed'), isEmptied({ status: 'failed' })], [true, false, false, false, false]);
});

test('isRefused: a timeout or the answer of a proxy does not say that nothing happened', () => {
  assert.deepEqual([refused('X'), { response: { data: { error: 'Internal server error' } } }, { code: 'ECONNABORTED' }, { response: { status: 504, data: '<html>' } }].map(isRefused), [true, true, false, false]);
});

test('shownStatus: a server whose group came without some of its permissions is not simply done', () => {
  const of = (result: object) => shownStatus({ status: 'done', result: { outcomes: [], changes: [], flows: [], musicBots: [], ...result } as unknown as ServerTemplateApplyResult });
  assert.equal(of({ outcomes: [{ status: 'created' }] }), 'done');
  assert.equal(of({ outcomes: [{ status: 'created', permFailures: [{ perm: 'x', message: 'no' }] }] }), 'partly');
  assert.equal(of({ flows: [{ status: 'failed' }] }), 'partly');
  assert.equal(of({ stopped: 'no answer' }), 'partly');
});
