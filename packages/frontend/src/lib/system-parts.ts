import type { MusicBotSummary, SystemFlowRow, SystemSshRow } from '@ts6/common';

export type SystemBot = Pick<MusicBotSummary, 'id' | 'name' | 'serverConfigId' | 'voicePort' | 'status' | 'connection'>;
export interface SystemParts { ssh: SystemSshRow[]; flows: SystemFlowRow[]; bots: SystemBot[] }
/** `sid` null: the connection itself, because its virtual servers are not known. */
interface Server { configId: number; sid: number | null; port: number | null }

/** What of all this belongs to one server. A connection standing in for its virtual servers gets everything that is theirs. */
export const partsOf = ({ configId, sid, port }: Server, { ssh, flows, bots }: SystemParts): SystemParts => ({
  // An SSH row without a virtual server is there when nothing watches the connection.
  ssh: ssh.filter((r) => r.configId === configId && (sid === null || r.sid === null || r.sid === sid)),
  flows: flows.filter((f) => f.configId === configId && (sid === null || f.sid === sid)),
  bots: bots.filter((b) => b.serverConfigId === configId && (sid === null || b.voicePort === port)),
});

/** What belongs to a virtual server its connection does not have (any more). Says nothing about connections whose virtual servers are not known. */
export function partsWithoutServer(servers: Server[], { ssh, flows, bots }: SystemParts): SystemParts {
  const missing = (configId: number, is: (s: Server) => boolean) => {
    const own = servers.filter((s) => s.configId === configId && s.sid !== null);
    return own.length > 0 && !own.some(is);
  };
  return {
    ssh: ssh.filter((r) => r.sid !== null && missing(r.configId, (s) => s.sid === r.sid)),
    flows: flows.filter((f) => missing(f.configId, (s) => s.sid === f.sid)),
    bots: bots.filter((b) => missing(b.serverConfigId, (s) => s.port === b.voicePort)),
  };
}

/** `disconnected` holds those that were stopped and those that will not try again by themselves. */
export function botCounts(bots: SystemBot[]) {
  const connected = bots.filter((b) => ['connected', 'playing', 'paused'].includes(b.status)).length;
  const reconnecting = bots.filter((b) => b.connection?.phase === 'connecting' || b.connection?.phase === 'retrying').length;
  return { connected, reconnecting, disconnected: bots.length - connected - reconnecting };
}
