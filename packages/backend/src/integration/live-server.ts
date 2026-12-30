// For the tests against a real TeamSpeak 6 server (*.itest.ts, `pnpm --filter @ts6/backend test:ts6`): the
// throwaway one that scripts/ts6-test-server.sh starts. Without it they fail, they do not skip themselves.
import { WebQueryClient } from '../ts-client/webquery-client.js';
import { Ts3Client } from '../voice/tslib/client.js';
import { buildCommand } from '../voice/tslib/commands.js';
import { generateIdentity, type IdentityData } from '../voice/tslib/identity.js';

export const SID = 1;
const apiKey = 'CI_ONLY_not_a_real_api_key';

export interface Answer { id: number; failedPermid?: number }

/** A TeamSpeak user of its own: connected, with a way to send commands and get TeamSpeak's answer to each. */
async function connect(ts: WebQueryClient, port: number, nickname: string, identity = generateIdentity(8)) {
  const client = new Ts3Client();
  client.setMaxListeners(0); // one per command under way
  client.on('error', () => {}); // a lost connection shows in the command that gets no answer
  const messages: string[] = [];
  client.on('textMessage', (m) => { if (m.targetmode === '1') messages.push(m.msg); });
  await client.connect({ host: '127.0.0.1', port, identity, nickname });
  const clid = client.getClientId();
  const [info] = await ts.execute(SID, 'clientinfo', { clid });
  let sent = 0;
  return {
    client,
    identity,
    clid,
    cldbid: Number(info.client_database_id),
    /** The private messages it got, in order. */
    messages,
    send: (command: string, params: Record<string, string | number>) => new Promise<Answer>((resolve, reject) => {
      const returnCode = `t${++sent}`;
      const answered = (p: Record<string, string>) => {
        if (p.return_code !== returnCode) return;
        clearTimeout(timer);
        client.off('ts3error', answered);
        resolve({ id: Number(p.id), ...(p.failed_permid ? { failedPermid: Number(p.failed_permid) } : {}) });
      };
      const timer = setTimeout(() => { client.off('ts3error', answered); reject(new Error(`No answer to ${command}`)); }, 15_000);
      client.on('ts3error', answered);
      client.sendCommand(buildCommand(command, { ...params, return_code: returnCode }));
    }),
    close: async () => { client.disconnect(); await client.whenClosed(); },
  };
}

/** The server that `scripts/ts6-test-server.sh <n>` starts. */
export function testServer(n: number) {
  const [webqueryPort, voicePort, sshPort] = [10090 + n, 9980 + n, 10030 + n];
  const ts = new WebQueryClient('127.0.0.1', webqueryPort, apiKey);
  return {
    ts, webqueryPort, voicePort, sshPort, apiKey,
    /** Several clients from one address, one after another, would otherwise count as a flood (error 3329). */
    raiseFloodLimits: () => ts.execute(SID, 'serveredit', {
      virtualserver_antiflood_points_needed_command_block: 100_000, virtualserver_antiflood_points_needed_ip_block: 100_000, virtualserver_antiflood_points_needed_plugin_block: 100_000,
    }),
    connectUser: (nickname: string, identity?: IdentityData) => connect(ts, voicePort, nickname, identity),
  };
}

export const { ts, raiseFloodLimits, connectUser } = testServer(1);
