import { workerData, parentPort } from 'worker_threads';
import { improveSecurity } from './identity.js';

// Raises an identity's security level by hand (#552). Only the public key and the offset come in -
// the private key never reaches this thread. Every better level found is reported at once, so a
// cancel (the parent terminates this worker) keeps the best level reached so far.
const { publicKeyString, keyOffset, target } = workerData as { publicKeyString: string; keyOffset: string; target: number };
const identity = { publicKeyString, keyOffset: BigInt(keyOffset) };
improveSecurity(identity, target, (level, offset) => {
  parentPort!.postMessage({ level, offset: offset.toString() });
});
parentPort!.postMessage({ done: true, offset: identity.keyOffset.toString() });
