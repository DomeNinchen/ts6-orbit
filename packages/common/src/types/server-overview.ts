/** One virtual server in the dashboard's overview of all servers. */
export interface VirtualServerOverview {
  sid: number;
  name: string;
  /** 'unknown': it runs, but TeamSpeak refused its figures. */
  state: 'online' | 'stopped' | 'unknown';
  /** Only while it is online. */
  stats: {
    /** Counted like the dashboard's online number, with the admin's filter for this virtual server. */
    onlineUsers: number;
    maxClients: number;
    channelCount: number;
    /** In seconds. */
    uptime: number;
    /** In milliseconds; -1 when the last measurement got no answer. */
    ping: number;
    version: string;
  } | null;
}
