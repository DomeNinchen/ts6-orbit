/**
 * Manages the Go sidecar child process lifecycle.
 * Spawns the WebRTC media relay binary and monitors it.
 */

import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';

export interface SidecarConfig {
  binaryPath: string;
  port?: number;
  ffmpegPath?: string;
  stunServers?: string[];
  videoCodec?: 'vp8' | 'vp9' | 'h264';
  videoBitrate?: string;
  videoResolution?: { width: number; height: number };
  videoFramerate?: number;
  audioBitrate?: string;
}

export class SidecarProcess extends EventEmitter {
  private process: ChildProcess | null = null;
  private config: SidecarConfig;

  constructor(config: SidecarConfig) {
    super();
    this.config = config;
    this.setMaxListeners(0); // every running stream listens for its end
  }

  get port(): number {
    return this.config.port ?? 9800;
  }

  start(): void {
    if (this.process) return;

    const { port } = this;
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      SIDECAR_PORT: String(port),
    };

    if (this.config.ffmpegPath) env.FFMPEG_PATH = this.config.ffmpegPath;
    if (this.config.stunServers?.length) env.STUN_SERVERS = this.config.stunServers.join(',');
    if (this.config.videoCodec) env.VIDEO_CODEC = this.config.videoCodec;
    if (this.config.videoBitrate) env.VIDEO_BITRATE = this.config.videoBitrate;
    if (this.config.videoResolution) {
      env.VIDEO_WIDTH = String(this.config.videoResolution.width);
      env.VIDEO_HEIGHT = String(this.config.videoResolution.height);
    }
    if (this.config.videoFramerate) env.VIDEO_FRAMERATE = String(this.config.videoFramerate);
    if (this.config.audioBitrate) env.AUDIO_BITRATE = this.config.audioBitrate;

    console.log(`[Sidecar] Starting: ${this.config.binaryPath} (port ${port})`);

    this.process = spawn(this.config.binaryPath, [], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.process.stdout?.on('data', (data: Buffer) => {
      const line = data.toString().trim();
      if (line) {
        console.log(`[Sidecar] ${line}`);
        this.emit('stdout', line);
      }
    });

    this.process.stderr?.on('data', (data: Buffer) => {
      const line = data.toString().trim();
      if (line) {
        console.log(`[Sidecar] ${line}`);
        this.emit('stderr', line);
      }
    });

    // 'exit', not 'close': an ffmpeg that outlives a killed sidecar keeps the pipes open, and 'close' never comes
    this.process.on('exit', (code) => {
      console.log(`[Sidecar] Exited (code=${code})`);
      this.process = null;
      this.emit('exited', code);
    });

    this.process.on('error', (err) => {
      console.error(`[Sidecar] Process error: ${err.message}`);
      this.process = null;
      // Don't re-emit as unhandled — just log and notify via 'exited'
      this.emit('exited', -1);
    });
  }

  async stop(): Promise<void> {
    if (!this.process) return;

    const proc = this.process;
    this.process = null;

    return new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        resolve();
      }, 3000);

      proc.removeAllListeners('exit');
      proc.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    });
  }

  isRunning(): boolean {
    return this.process !== null;
  }
}

// Without Docker all bots stream through one process: the first stream starts it, the last one ends it.
let shared: SidecarProcess | null = null;
let stopping: Promise<void> = Promise.resolve();

/** The shared process, started if none runs. Its port is that of whoever started it. */
export async function sharedSidecarProcess(config: SidecarConfig): Promise<SidecarProcess> {
  await stopping; // else the new one finds its port still taken
  if (shared) return shared;
  const proc = new SidecarProcess(config);
  proc.on('exited', () => { if (shared === proc) shared = null; });
  proc.start();
  shared = proc;
  return proc;
}

export function stopSharedSidecarProcess(): Promise<void> {
  if (shared) stopping = shared.stop();
  shared = null;
  return stopping;
}
