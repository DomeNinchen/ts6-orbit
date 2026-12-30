import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerTemplateApplyResult } from '@ts6/common';
import { runJobs, shownStatus, type DeployJob, type DeployStep } from '../src/lib/deploy.ts';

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

test('shownStatus: a server whose group came without some of its permissions is not simply done', () => {
  const of = (result: object) => shownStatus({ status: 'done', result: { outcomes: [], changes: [], flows: [], musicBots: [], ...result } as unknown as ServerTemplateApplyResult });
  assert.equal(of({ outcomes: [{ status: 'created' }] }), 'done');
  assert.equal(of({ outcomes: [{ status: 'created', permFailures: [{ perm: 'x', message: 'no' }] }] }), 'partly');
  assert.equal(of({ flows: [{ status: 'failed' }] }), 'partly');
  assert.equal(of({ stopped: 'no answer' }), 'partly');
});
