/**
 * HTTP client for the Go WebRTC sidecar process.
 * Manages peers, media sources, and health checks.
 */

import { AppError } from '../../middleware/error-handler.js';
import { withoutAddresses } from '../../utils/url-validator.js';

export interface SidecarStats {
  videoPort: number;
  audioPort: number;
  peerCount: number;
  peers: Record<string, { active: boolean; state: string }>;
  source: string;
  /** ffmpeg ended by itself (sidecar 2.4.0+); absent on older sidecars. */
  sourceEnded?: boolean;
  /** Video RTP packets received from ffmpeg so far (sidecar 2.4.0+). */
  videoPackets?: number;
}

export interface SidecarHealth {
  status: string;
  /** When this sidecar was started (4.1.0+): another value than before means its streams are gone. */
  startedAt?: number;
}

export class SidecarClient {
  private baseUrl: string;

  /** `stream` names the stream the calls are for; a sidecar older than 4.1.0 has only one and ignores it. */
  constructor(portOrUrl: number | string = 9800, private readonly stream?: string) {
    this.baseUrl = typeof portOrUrl === 'string'
      ? portOrUrl.replace(/(?<!\/)\/+$/, '')
      : `http://127.0.0.1:${portOrUrl}`;
  }

  async waitHealthy(timeoutMs: number = 6000): Promise<SidecarHealth> {
    const giveUp = Date.now() + timeoutMs;
    do {
      try {
        return await this.getHealth();
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    } while (Date.now() < giveUp);
    throw new AppError(502, 'The streaming sidecar does not answer');
  }

  async createPeer(id: string): Promise<{ sdp: string }> {
    return this.call('POST', '/peer/create', { id });
  }

  /** `applied` is missing on a sidecar older than 2.3.0, which does not say. */
  async setAnswer(id: string, sdp: string): Promise<{ applied?: boolean; reason?: string }> {
    return this.call('POST', '/peer/answer', { id, sdp });
  }

  async addIceCandidate(id: string, candidate: string, sdpMid: string, sdpMLineIndex: number): Promise<void> {
    await this.call('POST', '/peer/ice', { id, candidate, sdpMid, sdpMLineIndex });
  }

  async closePeer(id: string): Promise<void> {
    await this.call('POST', '/peer/close', { id });
  }

  async setSource(source: string, width?: number, height?: number, framerate?: number, bitrate?: string, loop?: boolean, volume?: number, audioSource?: string): Promise<void> {
    await this.call('POST', '/source', {
      source,
      width,
      height,
      framerate,
      bitrate,
      loop,
      volume,
      // Separate sound (sidecar 2.4.0+); left out for a single source so older sidecars see no change
      ...(audioSource ? { audioSource } : {}),
    });
  }

  /** Replaces the source with a plain picture carrying `text` (letters, digits, spaces and .!- only). */
  async showSlate(text: string, width: number, height: number, bitrate: string): Promise<void> {
    await this.call('POST', '/source', { source: '', text, width, height, bitrate, loop: false });
  }

  async stopSource(): Promise<void> {
    await this.call('POST', '/source/stop', {});
  }

  /** Starts the stream under its name; before this and after closeStream() the sidecar refuses calls for it (4.1.0+). */
  async openStream(): Promise<void> {
    await this.call('POST', '/stream/open', {});
  }

  /** Ends the stream with all its viewers, the browser preview included (4.1.0+; an older one answers 404). */
  async closeStream(): Promise<void> {
    await this.call('POST', '/stream/close', {});
  }

  /** Ends whatever an earlier run of the backend left running (4.1.0+). */
  async closeAllStreams(): Promise<void> {
    await this.call('POST', '/stream/close', { all: true });
  }

  /** Debug switches that live in the sidecar (2.5.0+; an older one answers 404). */
  async setDebug(audioNack: boolean): Promise<void> {
    await this.call('POST', '/debug', { audioNack });
  }

  async getStats(): Promise<SidecarStats> {
    return this.call('GET', this.stream ? `/stats?stream=${encodeURIComponent(this.stream)}` : '/stats');
  }

  async getHealth(): Promise<SidecarHealth> {
    return this.call('GET', '/health');
  }

  /** `multiStream`: it can run several streams at once (4.1.0+). */
  async getVersion(): Promise<{ version?: string; multiStream?: boolean }> {
    return this.call('GET', '/version');
  }

  private async call(method: string, endpoint: string, payload?: object): Promise<any> {
    const body = payload && { stream: this.stream, ...payload };
    // Without a limit a sidecar that hangs keeps a call waiting for 5 minutes. A new viewer takes longest: the
    // sidecar waits up to 5 s for each STUN server.
    const seconds = endpoint === '/health' ? 4 : /(stop|close)$/.test(endpoint) ? 5 : 30;
    const res = await fetch(`${this.baseUrl}${endpoint}`, {
      signal: AbortSignal.timeout(seconds * 1000),
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }).catch((err) => { throw new AppError(502, err.name === 'TimeoutError' ? 'The streaming sidecar does not answer' : 'The streaming sidecar cannot be reached', err.cause?.code); });
    if (!res.ok) {
      const text = withoutAddresses(await res.text());
      throw new AppError(502, `Sidecar ${endpoint}: ${res.status} ${text}`, undefined, res.status === 503 && endpoint === '/peer/create' ? 'VIDEO_PORTS_FULL' : undefined);
    }
    const text = await res.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  }
}
