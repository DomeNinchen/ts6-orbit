import { runBanJob, type BanJob } from '@ts6/common';

self.onmessage = (e: MessageEvent<BanJob>) => runBanJob(e.data, (answer) => self.postMessage(answer));
