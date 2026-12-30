import { workerData, parentPort } from 'worker_threads';
import { runBanJob, type BanJob } from '@ts6/common';

runBanJob(workerData as BanJob, (answer) => parentPort!.postMessage(answer));
