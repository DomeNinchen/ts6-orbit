import { EventEmitter } from 'events';
import type { PrismaClient } from '../generated/prisma/client.js';
import { SshQueryClient } from './ssh-query-client.js';
import type { SshSessionStatus } from '@ts6/common';
import { REENTER_ON_CONNECTION, UNDECRYPTABLE_HINT, decryptOrNull } from '../utils/crypto.js';
import { SSH_REQUIRED_MESSAGE } from '../utils/ssh-query.js';

export declare interface EventBridge {
  on(event: 'tsEvent', listener: (configId: number, sid: number, eventName: string, data: Record<string, string>) => void): this;
  on(event: 'sshConnected', listener: (configId: number, sid: number) => void): this;
  on(event: 'sshDisconnected', listener: (configId: number, sid: number) => void): this;
  on(event: 'sshError', listener: (configId: number, sid: number, err: Error) => void): this;
  emit(event: 'tsEvent', configId: number, sid: number, eventName: string, data: Record<string, string>): boolean;
  emit(event: 'sshConnected', configId: number, sid: number): boolean;
  emit(event: 'sshDisconnected', configId: number, sid: number): boolean;
  emit(event: 'sshError', configId: number, sid: number, err: Error): boolean;
}

export class EventBridge extends EventEmitter {
  private connections: Map<string, SshQueryClient> = new Map();
  private connecting: Map<string, Promise<boolean>> = new Map();
  /** Why a pair has no event session, for the system page; gone once it is registered for events. */
  private problems: Map<string, SshSessionStatus> = new Map();

  constructor(private prisma: PrismaClient) {
    super();
  }

  private makeKey(configId: number, sid: number): string {
    return `${configId}:${sid}`;
  }

  /**
   * Callers that arrive while a login is running share it, instead of finding a client that is not connected yet.
   * Resolves to whether the server connection has an SSH login at all, not to whether it worked.
   */
  connectServer(configId: number, sid: number): Promise<boolean> {
    const key = this.makeKey(configId, sid);
    const running = this.connecting.get(key);
    if (running) return running;

    const run = this.openConnection(key, configId, sid).finally(() => {
      if (this.connecting.get(key) === run) this.connecting.delete(key);
    });
    this.connecting.set(key, run);
    return run;
  }

  private async openConnection(key: string, configId: number, sid: number): Promise<boolean> {
    if (this.connections.has(key)) return true;

    const serverConfig = await this.prisma.tsServerConfig.findUnique({
      where: { id: configId },
    });

    if (!serverConfig) {
      console.warn(`[EventBridge] Server config ${configId} not found`);
      return false;
    }

    if (!serverConfig.sshUsername || !serverConfig.sshPassword || !serverConfig.sshPort) {
      console.warn(`[EventBridge] Server config ${configId} has no SSH credentials, skipping SSH connection`);
      this.problems.set(key, { state: 'noLogin' });
      return false;
    }

    const password = decryptOrNull(serverConfig.sshPassword, `The SSH password of server connection ${configId}`, REENTER_ON_CONNECTION);
    if (password === null) {
      this.problems.set(key, { state: 'refused', detail: `The SSH password ${UNDECRYPTABLE_HINT}` });
      return false;
    }

    const client = new SshQueryClient({
      host: serverConfig.host,
      port: serverConfig.sshPort,
      username: serverConfig.sshUsername,
      password,
    });

    client.on('ready', async () => {
      console.log(`[EventBridge] SSH connected to ${serverConfig.host}:${serverConfig.sshPort} for sid=${sid}`);
      try {
        await client.registerEvents(sid);
        this.problems.delete(key);
        this.emit('sshConnected', configId, sid);
      } catch (err: any) {
        this.problems.set(key, { state: 'refused', detail: err.message });
        console.error(`[EventBridge] Failed to register events for ${key}: ${err.message}`);
      }
    });

    client.on('event', (eventName: string, data: Record<string, string>) => {
      this.emit('tsEvent', configId, sid, eventName, data);
    });

    client.on('error', (err: Error) => {
      console.error(`[EventBridge] SSH error for ${key}: ${err.message}`);
      this.problems.set(key, { state: client.hasFatalError ? 'refused' : 'reconnecting', detail: err.message });
      this.emit('sshError', configId, sid, err);
    });

    client.on('close', () => {
      console.log(`[EventBridge] SSH disconnected for ${key}`);
      this.emit('sshDisconnected', configId, sid);
    });

    this.connections.set(key, client);

    try {
      await client.connect();
    } catch (err: any) {
      console.error(`[EventBridge] Initial SSH connection failed for ${key}: ${err.message}`);
      this.problems.set(key, { state: client.hasFatalError ? 'refused' : 'reconnecting', detail: err.message });
      // SshQueryClient reconnects by itself only after it had been connected once.
      if (client.hasFatalError) {
        this.connections.delete(key);
      } else {
        client.scheduleReconnect();
      }
    }
    return true;
  }

  async disconnectServer(configId: number, sid: number): Promise<void> {
    const key = this.makeKey(configId, sid);
    this.connecting.delete(key);
    this.problems.delete(key);
    const client = this.connections.get(key);
    if (client) {
      await client.destroy();
      this.connections.delete(key);
    }
  }

  /**
   * Tear down every SSH connection (base + command listeners) for a server
   * config, across all virtual servers/channels. Used when that config's SSH
   * credentials are edited — existing connections keep running on the old
   * credentials otherwise, since connectServer() no-ops while one is already
   * open. Callers are expected to reconnect afterwards (e.g. via
   * BotEngine.refreshServerConnections()).
   */
  async disconnectAllForConfig(configId: number): Promise<void> {
    const closing: Promise<void>[] = [];
    const prefix = `${configId}:`;
    for (const key of this.problems.keys()) if (key.startsWith(prefix)) this.problems.delete(key);

    // The next connectServer() must log in anew, not wait for the login that is being torn down here.
    for (const key of this.connecting.keys()) {
      if (key.startsWith(prefix)) this.connecting.delete(key);
    }
    for (const [key, client] of this.connections) {
      if (key.startsWith(prefix)) {
        closing.push(client.destroy());
        this.connections.delete(key);
      }
    }
    for (const [key, client] of this.commandListeners) {
      if (key.startsWith(prefix)) {
        closing.push(client.destroy());
        this.commandListeners.delete(key);
      }
    }

    await Promise.all(closing);
  }

  /** A connected event session of this server config (any virtual server), for checks that must not log in again. */
  liveClient(configId: number): SshQueryClient | undefined {
    const prefix = `${configId}:`;
    for (const [key, client] of this.connections) {
      if (key.startsWith(prefix) && client.isConnected) return client;
    }
    return undefined;
  }

  isConnected(configId: number, sid: number): boolean {
    const key = this.makeKey(configId, sid);
    const client = this.connections.get(key);
    return client?.isConnected ?? false;
  }

  /**
   * Execute a raw ServerQuery command on an existing (or on-demand) SSH connection.
   * Reuses the same connection used for event listening — no extra server slots.
   */
  async executeCommand(configId: number, sid: number, command: string): Promise<string> {
    const key = this.makeKey(configId, sid);
    let client = this.connections.get(key);

    // Connect on demand if no connection exists yet
    if (!client || !client.isConnected) {
      const hasLogin = await this.connectServer(configId, sid);
      client = this.connections.get(key);
      if (!client || !client.isConnected) {
        throw new Error(hasLogin ? 'SSH not connected' : SSH_REQUIRED_MESSAGE);
      }
    }

    return client.executeCommand(command);
  }

  /** How the event session of a virtual server is doing; `unused` when nothing opened one. */
  sessionStatus(configId: number, sid: number): SshSessionStatus {
    const key = this.makeKey(configId, sid);
    const client = this.connections.get(key);
    const problem = this.problems.get(key);
    // An error on a session that stayed up, or one from before it came back, is not its state.
    if (client?.isConnected && problem?.state !== 'refused') return { state: 'connected' };
    return problem ?? { state: client ? 'reconnecting' : 'unused' };
  }

  /** The chat command listeners of a virtual server: how many there are and how many are connected. */
  commandListenerCount(configId: number, sid: number): { total: number; connected: number } {
    const clients = [...this.commandListeners].filter(([key]) => key.startsWith(`${configId}:${sid}:cmd:`)).map(([, client]) => client);
    return { total: clients.length, connected: clients.filter((c) => c.isConnected).length };
  }

  getConnectedKeys(): string[] {
    return Array.from(this.connections.keys());
  }

  private commandListeners: Map<string, SshQueryClient> = new Map();

  private makeCmdKey(configId: number, sid: number, channelId: number): string {
    return `${configId}:${sid}:cmd:${channelId}`;
  }

  async connectCommandListener(configId: number, sid: number, channelId: number): Promise<void> {
    const key = this.makeCmdKey(configId, sid, channelId);
    if (this.commandListeners.has(key)) return;

    const serverConfig = await this.prisma.tsServerConfig.findUnique({ where: { id: configId } });
    if (!serverConfig?.sshUsername || !serverConfig.sshPassword || !serverConfig.sshPort) return;
    const password = decryptOrNull(serverConfig.sshPassword, `The SSH password of server connection ${configId}`, REENTER_ON_CONNECTION);
    if (password === null) return;

    const client = new SshQueryClient({
      host: serverConfig.host,
      port: serverConfig.sshPort,
      username: serverConfig.sshUsername,
      password,
    });

    client.on('ready', async () => {
      console.log(`[EventBridge] CMD listener SSH connected for ${key}`);
      try {
        await client.registerCommandListener(sid, channelId);
      } catch (err: any) {
        console.error(`[EventBridge] CMD listener register failed for ${key}: ${err.message}`);
      }
    });

    client.on('event', (eventName: string, data: Record<string, string>) => {
      // Marker so engine can keep backward compatibility:
      // triggers WITHOUT channelId should only react to base connection events
      const enriched = { ...data, __cmd_listener_channel_id: String(channelId) };
      this.emit('tsEvent', configId, sid, eventName, enriched);
    });

    client.on('error', (err: Error) => console.error(`[EventBridge] CMD listener SSH error for ${key}: ${err.message}`));
    client.on('close', () => console.log(`[EventBridge] CMD listener SSH disconnected for ${key}`));

    this.commandListeners.set(key, client);
    try { await client.connect(); } catch (err: any) {
      console.error(`[EventBridge] CMD listener initial connect failed for ${key}: ${err.message}`);
      if (client.hasFatalError) this.commandListeners.delete(key);
      else client.scheduleReconnect();
    }
  }

  async disconnectCommandListener(configId: number, sid: number, channelId: number): Promise<void> {
    const key = this.makeCmdKey(configId, sid, channelId);
    const client = this.commandListeners.get(key);
    if (client) {
      await client.destroy();
      this.commandListeners.delete(key);
    }
  }

  getCommandListenerChannelIds(configId: number, sid: number): number[] {
    const prefix = `${configId}:${sid}:cmd:`;
    return Array.from(this.commandListeners.keys())
      .filter(k => k.startsWith(prefix))
      .map(k => Number.parseInt(k.split(':').pop() || '0', 10))
      .filter(n => Number.isFinite(n) && n > 0);
  }

  getCommandListenerKeys(): string[] {
    return Array.from(this.commandListeners.keys());
  }

  async destroy(): Promise<void> {
    const closing: Promise<void>[] = [];

    // existing "base" SSH connections
    for (const client of this.connections.values()) {
      closing.push(client.destroy());
    }
    this.connections.clear();

    // command listener SSH connections
    for (const client of this.commandListeners.values()) {
      closing.push(client.destroy());
    }
    this.commandListeners.clear();

    await Promise.all(closing);
    this.removeAllListeners();
  }
}
