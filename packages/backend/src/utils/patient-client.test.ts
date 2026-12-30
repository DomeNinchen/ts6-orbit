import { it } from 'node:test';
import assert from 'node:assert/strict';
import { TSApiError } from '../middleware/error-handler.js';
import { patient } from './patient-client.js';

it('asks again after a flood refusal, but not after an error, a timeout or a long block', async () => {
  const run = async (...answers: Array<Error | string>) => {
    let asked = 0;
    const answer = async () => { const a = answers[Math.min(asked++, answers.length - 1)]; if (a instanceof Error) throw a; return a; };
    const client = patient({ execute: answer, executeJsonBody: answer }, [1, 1]);
    const results = await Promise.allSettled([client.execute(1, 'x')]);
    return [asked, results[0].status === 'fulfilled' ? results[0].value : (results[0].reason as Error).message];
  };
  const hungUp = new TSApiError(-1, 'socket hang up', undefined, 'ECONNRESET');
  const flooding = new TSApiError(524, 'client is flooding - please wait 1 seconds');
  assert.deepEqual(await run(hungUp, flooding, 'ok'), [3, 'ok']);
  assert.deepEqual(await run(flooding), [3, flooding.message], 'gives up in the end');
  for (const err of [new TSApiError(1282, 'database duplicate entry'), new TSApiError(-1, 'timeout', undefined, 'ECONNABORTED'), new TSApiError(3329, 'banned - you may retry in 529 seconds')]) {
    assert.deepEqual(await run(err, 'ok'), [1, err.message]);
  }
});
