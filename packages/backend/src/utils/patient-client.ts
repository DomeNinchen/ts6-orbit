// For runs of many commands (#714): waits and asks again where TeamSpeak's flood protection turns a command away, instead of
// giving up. Measured on 6.0.0-beta15.1 without the allowlist: it closes the connection or answers 524 every five commands or
// so, a command turned away was never carried out (23 of 23, also creating), and two seconds of silence were always enough.
import type { QueryClient } from './id-references.js';

const WAITS = [2000, 4000, 8000, 16_000];

function turnedAway(err: unknown): boolean {
  const { code, transportCode, message } = err as { code?: number; transportCode?: string; message?: string };
  // A timeout is no refusal: the command may have run.
  if (code === -1) return transportCode === 'ECONNRESET';
  // A block that lasts minutes is not waited for.
  return code === 524 || (code === 3329 && Number(/ (\d+) seconds/.exec(message ?? '')?.[1] ?? 0) <= 30);
}

export function patient(client: QueryClient, waits = WAITS): QueryClient {
  const keepAsking = async <T>(ask: () => Promise<T>): Promise<T> => {
    for (const wait of waits) {
      try { return await ask(); } catch (err) { if (!turnedAway(err)) throw err; }
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    return ask();
  };
  return {
    execute: (sid, command, params) => keepAsking(() => client.execute(sid, command, params)),
    executeJsonBody: (sid, command, body) => keepAsking(() => client.executeJsonBody(sid, command, body)),
  };
}
