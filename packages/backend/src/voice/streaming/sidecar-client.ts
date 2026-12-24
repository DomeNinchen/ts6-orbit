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

export class SidecarClient {
  private baseUrl: string;

  constructor(portOrUrl: number | string = 9800) {
    this.baseUrl = typeof portOrUrl === 'string'
      ? portOrUrl.replace(/\/+$/, '')
      : `http://127.0.0.1:${portOrUrl}`;
  }

  async waitHealthy(timeoutMs: number = 6000): Promise<void> {
    const maxAttempts = Math.ceil(timeoutMs / 200);
    for (let i = 0; i < maxAttempts; i++) {
      try {
        await this.call('GET', '/health');
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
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
    await this.call('POST', '/source/stop');
  }

  /** Debug switches that live in the sidecar (2.5.0+; an older one answers 404). */
  async setDebug(audioNack: boolean): Promise<void> {
    await this.call('POST', '/debug', { audioNack });
  }

  async getStats(): Promise<SidecarStats> {
    return this.call('GET', '/stats');
  }

  async getHealth(): Promise<{ status: string; videoPort: number; audioPort: number }> {
    return this.call('GET', '/health');
  }

  private async call(method: string, endpoint: string, body?: any): Promise<any> {
    const res = await fetch(`${this.baseUrl}${endpoint}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }).catch((err) => { throw new AppError(502, 'The streaming sidecar cannot be reached', err.cause?.code); });
    if (!res.ok) {
      const text = await res.text();
      throw new AppError(502, `Sidecar ${endpoint}: ${res.status} ${withoutAddresses(text)}`);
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
