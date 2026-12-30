import { Client as SSH2Client, type ClientChannel } from 'ssh2';
import { EventEmitter } from 'events';
import { parseQueryResponse } from '@ts6/common';
import { TS_EVENT_TYPES } from '@ts6/common';
import crypto from 'crypto';
import { isDebugEnabled } from '../utils/debug-flags.js';
import { maskSecretsInLine } from '../utils/mask-secrets.js';
import { forgetSshRejection, oneLoginAtATime, rememberSshRejection, sshRejection } from '../utils/ssh-login-guard.js';

export interface SshQueryClientOptions {
  host: string;
  port: number;
  username: string;
  password: string;
}

interface QueuedCommand {
  command: string;
  resolve: (result: string) => void;
  reject: (err: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  responseLines: string[];
}

export declare interface SshQueryClient {
  on(event: 'ready', listener: () => void): this;
  on(event: 'event', listener: (eventName: string, data: Record<string, string>) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'close', listener: () => void): this;
  emit(event: 'ready'): boolean;
  emit(event: 'event', eventName: string, data: Record<string, string>): boolean;
  emit(event: 'error', err: Error): boolean;
  emit(event: 'close'): boolean;
}

export class SshQueryClient extends EventEmitter {
  private ssh: SSH2Client | null = null;
  private shell: ClientChannel | null = null;
  private commandQueue: QueuedCommand[] = [];
  private currentCommand: QueuedCommand | null = null;
  private responseBuffer: string = '';
  private connected: boolean = false;
  private destroyed: boolean = false;
  private bannerReceived: boolean = false;
  private reconnectAttempt: number = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private fatalError: boolean = false;
  private readonly nickSuffix = crypto.randomBytes(3).toString('hex'); // z.B. "a1b2c3"
  private reconnecting: boolean = false;

  constructor(private options: SshQueryClientOptions) {
    super();
  }

  async connect(): Promise<void> {
    if (this.destroyed) return;
    return oneLoginAtATime(this.options, () => this.login());
  }

  private login(): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    // Never repeat refused credentials: TS6 blocks a non-allowlisted address after its second failed login.
    const refused = sshRejection(this.options);
    if (refused) {
      this.fatalError = true;
      return Promise.reject(Object.assign(
        new Error(`SSH login not retried, these credentials were refused at ${refused.at.toISOString()}: ${refused.message}`),
        { level: 'client-authentication' },
      ));
    }

    return new Promise<void>((resolve, reject) => {
      // Captured locally and used throughout instead of re-reading `this.ssh`
      // inside the callbacks below: if destroy() runs while this connect()
      // is still in flight, it clears `this.ssh` (and may even be racing a
      // *different* reconnect attempt that already replaced it) - reading
      // `this.ssh` at callback time could then act on the wrong instance,
      // or throw on null. The `this.destroyed` checks below let an in-flight
      // attempt notice a concurrent destroy() and cleanly abort instead.
      const ssh = new SSH2Client();
      this.ssh = ssh;
      let settled = false;

      // Timeout for the entire connect+banner sequence
      const connectTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          const err = new Error(`SSH connect timeout for ${this.options.host}:${this.options.port}`);
          console.error(`[SshQueryClient] ${err.message}`);
          this.emit('error', err);
          reject(err);
          try { ssh.end(); } catch { }
        }
      }, 15000);

      ssh.on('ready', () => {
        if (this.destroyed) { try { ssh.end(); } catch { } return; }
        ssh.shell(false, (err, channel) => {
          if (err) {
            if (!settled) { settled = true; clearTimeout(connectTimeout); reject(err); }
            this.emit('error', err);
            return;
          }
          if (this.destroyed) { try { channel.close(); } catch { } try { ssh.end(); } catch { } return; }

          this.shell = channel;
          this.responseBuffer = '';
          this.bannerReceived = false;

          channel.on('data', (data: Buffer) => {
            this.onShellData(data);
            // Check if banner has been received after processing data
            if (!this.connected && this.bannerReceived) {
              if (this.destroyed) { try { channel.close(); } catch { } try { ssh.end(); } catch { } return; }
              this.connected = true;
              forgetSshRejection(this.options);
              this.reconnectAttempt = 0;
              this.reconnecting = false;
              this.startKeepalive();
              this.emit('ready');
              if (!settled) { settled = true; clearTimeout(connectTimeout); resolve(); }
            }
          });

          channel.on('close', () => {
            this.connected = false;
            this.bannerReceived = false;
            this.rejectAllPending('SSH channel closed');
            if (!this.destroyed) {
              this.emit('close');
              this.scheduleReconnect();
            }
          });

          channel.stderr.on('data', (data: Buffer) => {
            console.error(`[SshQueryClient] stderr: ${data.toString('utf-8')}`);
          });
        });
      });

      ssh.on('error', (err: Error) => {
        const isAuthError = err.message.includes('authentication') || err.message.includes('Auth');
        if (isAuthError) {
          this.fatalError = true;
          rememberSshRejection(this.options, err.message);
          console.error(`[SshQueryClient] Fatal auth error for ${this.options.host}:${this.options.port}: ${err.message}`);
        }
        this.emit('error', err);
        if (!settled) {
          settled = true;
          clearTimeout(connectTimeout);
          reject(err);
        }
      });

      ssh.on('close', () => {
        const wasConnected = this.connected;
        this.connected = false;
        this.bannerReceived = false;
        this.stopKeepalive();
        this.rejectAllPending('SSH connection closed');
        // TS6 closes right after the handshake, without an error, while it blocks this address
        // after failed logins: say so now instead of waiting for the connect timeout.
        if (!settled) {
          settled = true;
          clearTimeout(connectTimeout);
          reject(Object.assign(new Error('SSH connection closed by the server before login'), { level: 'closed-before-login' }));
        }
        if (!this.destroyed && wasConnected) {
          this.emit('close');
          this.scheduleReconnect();
        }
      });

      ssh.connect({
        host: this.options.host,
        port: this.options.port,
        username: this.options.username,
        password: this.options.password,
        keepaliveInterval: 30000, // TCP-level keepalive every 30s
        keepaliveCountMax: 3, // Disconnect after 3 missed keepalives (~90s)
        readyTimeout: 10000,
      });
    });
  }

  async executeCommand(command: string, timeoutMs: number = 10000): Promise<string> {
    if (!this.connected || !this.shell) {
      throw new Error('SSH not connected');
    }

    return new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.currentCommand === entry) {
          this.currentCommand = null;
          this.processQueue();
        } else {
          const idx = this.commandQueue.indexOf(entry);
          if (idx !== -1) this.commandQueue.splice(idx, 1);
        }
        reject(new Error(`Command timed out after ${timeoutMs}ms: ${command}`));
      }, timeoutMs);

      const entry: QueuedCommand = {
        command,
        resolve,
        reject,
        timeout,
        responseLines: [],
      };

      this.commandQueue.push(entry);
      if (!this.currentCommand) {
        this.processQueue();
      }
    });
  }

  /** Used by registerCommandListener to enter its chat command trigger's channel -
   * looks up this connection's own clid via whoami and moves it into the given channel. */
  private async moveSelfToChannel(channelId: number): Promise<void> {
    try {
      const who = await this.executeCommand('whoami');
      const first = (who.split('\n')[0] || '').trim();
      const me = parseQueryResponse(first)[0] || {};
      const clid =
        me.clid ??
        me.client_id ??
        me.clientid ??
        me.clientId ??
        (() => {
          const m = first.match(/(?:clid|client_id)=(\d+)/);
          return m?.[1];
        })();

      if (clid) {
        await this.executeCommand(`clientmove clid=${clid} cid=${channelId}`);
      } else {
        console.warn('[SshQueryClient] whoami did not return clid; cannot clientmove');
      }
    } catch (err: any) {
      console.warn(`[SshQueryClient] Failed to move query client to channel ${channelId}: ${err.message}`);
    }
  }

  async registerEvents(sid: number): Promise<void> {
    if (this.destroyed) return;
    console.log(`[SshQueryClient] Registering events for sid=${sid} on ${this.options.host}`);
    await this.executeCommand(`use sid=${sid}`);

    // Set nickname so the bot is identifiable, and mark as query client type
    try {
      await this.executeCommand(`clientupdate client_nickname=TS6-Orbit-Bot-${sid}-${this.nickSuffix}`);
    } catch { }

    for (const eventType of TS_EVENT_TYPES) {
      const cmd = eventType === 'channel'
        ? `servernotifyregister event=${eventType} id=0`
        : `servernotifyregister event=${eventType}`;
      try {
        await this.executeCommand(cmd);
      } catch (err: any) {
        // error id=516 = already registered, ignore
        if (!err.message?.includes('516')) {
          console.warn(`[SshQueryClient] Failed to register event ${eventType}: ${err.message}`);
        }
      }
    }

    console.log(`[SshQueryClient] Events registered for sid=${sid}`);
  }

  async registerCommandListener(sid: number, channelId: number): Promise<void> {
    if (this.destroyed) return;
    console.log(`[SshQueryClient] Registering command listener for sid=${sid}, channelId=${channelId} on ${this.options.host}`);

    await this.executeCommand(`use sid=${sid}`);


    try {
      await this.executeCommand(`clientupdate client_nickname=TS6-Orbit-Cmd-${channelId}-${this.nickSuffix}`);
    } catch (err: any) {
      if (String(err.message || '').toLowerCase().includes('nickname')) {
        const extra = crypto.randomBytes(2).toString('hex');
        try {
          await this.executeCommand(`clientupdate client_nickname=TS6-Orbit-Cmd-${channelId}-${this.nickSuffix}-${extra}`);
        } catch { }
      }
    }

    // Move query client into the channel (required for channel chat notifications)
    await this.moveSelfToChannel(channelId);

    // Register ONLY textchannel for this channel
    try {
      await this.executeCommand(`servernotifyregister event=textchannel id=${channelId}`);
    } catch (err: any) {
      if (!err.message?.includes('516')) {
        console.warn(`[SshQueryClient] Failed to register textchannel for channel ${channelId}: ${err.message}`);
      }
    }

    console.log(`[SshQueryClient] Command listener ready for sid=${sid}, channelId=${channelId}`);
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get hasFatalError(): boolean {
    return this.fatalError;
  }

  /**
   * Closes the SSH connection and waits for the underlying socket to actually
   * finish tearing down (ssh2's 'close' event) before resolving, up to a
   * short safety timeout. `ssh.end()` only starts an async teardown — if the
   * caller (process shutdown) doesn't wait for it, the TS server can still
   * see this query client as connected for a while after we've moved on,
   * which is what caused the "nickname already in use" / "already member of
   * channel" errors on a fast container restart.
   *
   * Sends a ServerQuery `quit` before closing the shell channel, rather than
   * just tearing down the transport - a plain `ssh.end()`/`shell.close()`
   * (what this used to do) drops the connection out from under the server,
   * which it logs as `reason 'connection lost'` instead of a clean
   * `disconnecting`. Reported upstream (teamspeak/teamspeak6-server#124) as
   * the trigger for a real heap-corruption crash on this exact server
   * version when a ServerQuery connection disconnects this abruptly - this
   * doesn't fix that server-side bug, but avoids tripping it from our side.
   */
  async destroy(): Promise<void> {
    this.destroyed = true;
    this.stopKeepalive();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.rejectAllPending('Client destroyed');
    if (this.shell) {
      try {
        this.shell.write('quit\n');
        // Give the write a moment to actually reach the socket and the
        // server a moment to process it, before we sever the channel below -
        // otherwise this is no better than not sending `quit` at all.
        await new Promise((r) => setTimeout(r, 150));
      } catch { }
      this.shell.close();
      this.shell = null;
    }
    this.connected = false;

    const ssh = this.ssh;
    this.ssh = null;
    if (!ssh) return Promise.resolve();

    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(safety);
        resolve();
      };
      const safety = setTimeout(done, 2000);
      safety.unref?.();
      ssh.once('close', done);
      ssh.end();
    });
  }

  private forceDisconnect(): void {
    this.connected = false;
    this.bannerReceived = false;
    this.stopKeepalive();
    this.rejectAllPending('Keepalive timeout');
    if (this.shell) {
      try { this.shell.close(); } catch {}
      this.shell = null;
    }
    if (this.ssh) {
      try { this.ssh.end(); } catch {}
      this.ssh = null;
    }
    if (!this.destroyed) {
      this.emit('close');
      this.scheduleReconnect();
    }
  }

  // --- Internals ---

  private onShellData(data: Buffer): void {
    this.responseBuffer += data.toString('utf-8');
    const lines = this.responseBuffer.split(/\r?\n/);
    // Keep the last (possibly incomplete) line in the buffer
    this.responseBuffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      // Wait for banner before processing commands
      if (!this.bannerReceived) {
        // TS SSH banner: "TS3" followed by "Welcome to the TeamSpeak ServerQuery interface..."
        // Some versions also send "virtualserver_status=..." + "error id=0 msg=ok" after Welcome.
        // We mark the banner as complete once we see the Welcome line, since commands can be
        // sent immediately after it. Any trailing status/error lines are consumed below.
        if (trimmed === 'TS3' || trimmed.includes('TS3 Client')) {
          continue;
        }
        if (trimmed.startsWith('Welcome')) {
          this.bannerReceived = true;
          continue;
        }
        // Consume any other banner lines (e.g., virtualserver_status=, error id=0)
        if (trimmed.startsWith('virtualserver_status=') || trimmed.startsWith('error id=0')) {
          continue;
        }
        continue;
      }

      // Notify events start with "notify"
      if (trimmed.startsWith('notify')) {
        this.handleNotifyLine(trimmed);
        continue;
      }

      // Error line terminates a command response
      if (trimmed.startsWith('error ')) {
        this.handleErrorLine(trimmed);
        continue;
      }

      // Regular response data line — accumulate for current command
      if (this.currentCommand) {
        this.currentCommand.responseLines.push(trimmed);
      }
    }
  }

  private handleNotifyLine(line: string): void {
    // Extract event name (everything before first space)
    const spaceIdx = line.indexOf(' ');
    if (spaceIdx === -1) {
      this.emit('event', line, {});
      return;
    }

    const eventName = line.substring(0, spaceIdx);
    const dataStr = line.substring(spaceIdx + 1);

    try {
      const entries = parseQueryResponse(dataStr);
      // Emit once per pipe-separated entry (usually just one for events)
      for (const entry of entries) {
        this.emit('event', eventName, entry);
      }
    } catch {
      this.emit('event', eventName, {});
    }
  }

  private handleErrorLine(line: string): void {
    if (!this.currentCommand) return;

    const cmd = this.currentCommand;
    clearTimeout(cmd.timeout);
    this.currentCommand = null;

    // Parse "error id=N msg=..."
    const parsed = parseQueryResponse(line.substring(6))[0] || {};
    const errorId = Number.parseInt(parsed.id || '0');

    if (errorId === 0) {
      // Success
      if (isDebugEnabled('query')) {
        console.log(`[SSH Query ${this.options.host}:${this.options.port}] ← ok ${maskSecretsInLine(cmd.responseLines.join(' | ')) || '(empty)'}`);
      }
      cmd.resolve(cmd.responseLines.join('\n'));
    } else {
      if (isDebugEnabled('query')) {
        console.log(`[SSH Query ${this.options.host}:${this.options.port}] ← error id=${errorId} msg=${parsed.msg || 'Unknown error'}`);
      }
      cmd.reject(Object.assign(new Error(`TS error ${errorId}: ${[parsed.msg || 'Unknown error', parsed.extra_msg].filter(Boolean).join(' - ')}`), { failedPermid: parsed.failed_permid }));
    }

    this.processQueue();
  }

  private processQueue(): void {
    if (this.currentCommand || this.commandQueue.length === 0) return;
    if (!this.shell || !this.connected) return;

    this.currentCommand = this.commandQueue.shift()!;
    this.currentCommand.responseLines = [];
    if (isDebugEnabled('query')) {
      console.log(`[SSH Query ${this.options.host}:${this.options.port}] → ${maskSecretsInLine(this.currentCommand.command)}`);
    }
    this.shell.write(this.currentCommand.command + '\n');
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    let consecutiveFailures = 0;
    this.keepaliveTimer = setInterval(() => {
      if (this.connected) {
        this.executeCommand('whoami', 5000)
          .then(() => { consecutiveFailures = 0; })
          .catch((err) => {
            consecutiveFailures++;
            console.warn(`[SshQueryClient] Keepalive failed for ${this.options.host}:${this.options.port} (${consecutiveFailures}/3): ${err.message}`);
            if (consecutiveFailures >= 3) {
              console.error(`[SshQueryClient] Keepalive failed 3 times, forcing disconnect for ${this.options.host}:${this.options.port}`);
              this.forceDisconnect();
            }
          });
      }
    }, 30000);
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  /** Next attempt after a growing delay; for the owner of a client whose first connect() failed. */
  scheduleReconnect(): void {
    if (this.destroyed || this.fatalError || this.reconnecting) return;
    this.reconnecting = true;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempt), 30000);
    console.log(`[SshQueryClient] Reconnecting to ${this.options.host}:${this.options.port} in ${delay}ms (attempt ${this.reconnectAttempt + 1})`);

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectAttempt++;
      this.reconnecting = false;
      try {
        await this.connect();
      } catch (err: any) {
        console.error(`[SshQueryClient] Reconnect failed: ${err.message}`);
        // An attempt that is refused or reset (the server is still starting after a restart) never
        // reaches the 'close' handlers, which only act for a connection that had been up - so
        // nothing else would schedule the next attempt, and the client stayed dead for good.
        // scheduleReconnect() already declines when the client was destroyed or its login refused.
        this.scheduleReconnect();
      }
    }, delay);
  }

  private rejectAllPending(reason: string): void {
    if (this.currentCommand) {
      clearTimeout(this.currentCommand.timeout);
      this.currentCommand.reject(new Error(reason));
      this.currentCommand = null;
    }
    for (const cmd of this.commandQueue) {
      clearTimeout(cmd.timeout);
      cmd.reject(new Error(reason));
    }
    this.commandQueue = [];
  }
}
