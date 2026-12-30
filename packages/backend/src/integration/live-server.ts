// For the tests against a real TeamSpeak 6 server (*.itest.ts, `pnpm --filter @ts6/backend test:ts6`): the
// throwaway one that scripts/ts6-test-server.sh starts. Without it they fail, they do not skip themselves.
import { WebQueryClient } from '../ts-client/webquery-client.js';
import { Ts3Client } from '../voice/tslib/client.js';
import { buildCommand } from '../voice/tslib/commands.js';
import { generateIdentity } from '../voice/tslib/identity.js';

export const SID = 1;
export const ts = new WebQueryClient('127.0.0.1', 10091, 'CI_ONLY_not_a_real_api_key');

/** Several clients from one address, one after another, would otherwise count as a flood (error 3329). */
export const raiseFloodLimits = () => ts.execute(SID, 'serveredit', {
  virtualserver_antiflood_points_needed_command_block: 100_000, virtualserver_antiflood_points_needed_ip_block: 100_000, virtualserver_antiflood_points_needed_plugin_block: 100_000,
});

export interface Answer { id: number; failedPermid?: number }

/** A TeamSpeak user of its own: connected, with a way to send commands and get TeamSpeak's answer to each. */
export async function connectUser(nickname: string, identity = generateIdentity(8)) {
  const client = new Ts3Client();
  client.on('error', () => {}); // a lost connection shows in the command that gets no answer
  await client.connect({ host: '127.0.0.1', port: 9981, identity, nickname });
  const clid = client.getClientId();
  const [info] = await ts.execute(SID, 'clientinfo', { clid });
  let sent = 0;
  return {
    identity,
    clid,
    cldbid: Number(info.client_database_id),
    send: (command: string, params: Record<string, string | number>) => new Promise<Answer>((resolve, reject) => {
      const returnCode = `t${++sent}`;
      const answered = (p: Record<string, string>) => {
        if (p.return_code !== returnCode) return;
        clearTimeout(timer);
        client.off('ts3error', answered);
        resolve({ id: Number(p.id), ...(p.failed_permid ? { failedPermid: Number(p.failed_permid) } : {}) });
      };
      const timer = setTimeout(() => { client.off('ts3error', answered); reject(new Error(`No answer to ${command}`)); }, 5000);
      client.on('ts3error', answered);
      client.sendCommand(buildCommand(command, { ...params, return_code: returnCode }));
    }),
    close: async () => { client.disconnect(); await client.whenClosed(); },
  };
}
