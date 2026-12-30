import { spawn, type ChildProcess } from "child_process";
import type { Readable } from "stream";
import OpusScript from "opusscript";
import { validateUrl, refusedUrlError } from "../../utils/url-validator.js";

export const SAMPLE_RATE = 48000;
export const CHANNELS = 2;
export const FRAME_SIZE = 960; // 20ms at 48kHz
export const BYTES_PER_FRAME = FRAME_SIZE * CHANNELS * 2; // 16-bit = 2 bytes per sample
export const FRAME_MS = 20;
const BITRATE = 96000;

/** The memory all encoders share, as the newest one found it: when it has to grow, a new one takes its place. */
let heap: ArrayBuffer;

export class AudioPipeline {
  private encoder: OpusScript;
  private opusPeak = 0;
  private lastOpusPeakLog = 0;

  constructor() {
    this.encoder = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.AUDIO);
    heap = (this.encoder as any).outPCM.buffer;
    this.encoder.setBitrate(BITRATE);
    // After this.encoder.setBitrate(BITRATE);

    const OPUS_SET_VBR = 4006;
    const OPUS_SET_VBR_CONSTRAINT = 4020;
    const OPUS_SET_SIGNAL = 4024;

    const OPUS_SIGNAL_MUSIC = 3002;

    // Hard CBR (reduces spikes)
    this.encoder.encoderCTL(OPUS_SET_VBR, 0);

    // (Optional; CBR ignores it, but harmless)
    this.encoder.encoderCTL(OPUS_SET_VBR_CONSTRAINT, 1);

    // Tell encoder it’s music (helps tuning)
    this.encoder.encoderCTL(OPUS_SET_SIGNAL, OPUS_SIGNAL_MUSIC);
  }

  /**
   * opusscript 0.1.1 puts its input at twice the address it reserved, which is past the end of the memory from the 55th
   * encoder on, and never notices that the memory was replaced. So both of its buffers are set here.
   */
  private useHeap(): void {
    const encoder = this.encoder as any;
    if (encoder.inPCM.byteOffset === encoder.inPCMPointer) return; // 0 once the memory was replaced
    encoder.inPCM = new Uint16Array(heap, encoder.inPCMPointer, encoder.inPCMLength / 2);
    encoder.outOpus = new Uint8Array(heap, encoder.outOpusPointer, OpusScript.MAX_PACKET_SIZE);
  }

  /**
   * Encode a single PCM frame to Opus, applying volume scaling in real-time.
   */
  encodeFrame(pcmFrame: Buffer, volume: number): Buffer {
    let input = pcmFrame;
    if (volume !== 100) {
      const scaled = Buffer.alloc(pcmFrame.length);
      const factor = volume / 100;
      for (let i = 0; i < pcmFrame.length; i += 2) {
        const sample = pcmFrame.readInt16LE(i);
        const v = Math.round(sample * factor);
        scaled.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i);
      }
      input = scaled;
    }
    this.useHeap();
    const encoded = this.encoder.encode(input, FRAME_SIZE);
    const opusFrame = Buffer.isBuffer(encoded) ? encoded : Buffer.from(encoded);

    this.opusPeak = Math.max(this.opusPeak, opusFrame.length);

    //const now = Date.now();
    //if (now - this.lastOpusPeakLog > 1000) {
    //  console.log(`[voice] opus peak (1s): ${this.opusPeak} bytes`);
    //  this.opusPeak = 0;
    //  this.lastOpusPeakLog = now;
    //}

    return opusFrame;
  }

  /**
   * Stream audio from a URL to raw PCM (for live radio streams).
   * Returns a readable stdout stream + kill function. Does NOT buffer the entire stream.
   */
  async toPcmStream(url: string, audioFilter?: string | null): Promise<{ stdout: Readable; process: ChildProcess; kill: () => void }> {
    // C4: Validate URL before passing to ffmpeg
    const urlCheck = await validateUrl(url, { allowedProtocols: ['http:', 'https:'] });
    if (!urlCheck.valid) {
      throw refusedUrlError(urlCheck.error);
    }

    return this.spawnPcm([
      "-reconnect", "1",
      "-reconnect_streamed", "1",
      "-reconnect_delay_max", "5",
      "-i", url,
    ], audioFilter);
  }

  /**
   * Decode an audio file to raw PCM as a stream, from `startSec` on. Songs are
   * decoded while they play instead of up front, so a bot never holds a whole
   * song in memory (a 26-minute mix is ~300 MB of PCM).
   */
  fileToPcmStream(filePath: string, startSec = 0, audioFilter?: string | null): { stdout: Readable; process: ChildProcess; kill: () => void } {
    // -ss before -i seeks the input; for audio that is sample-accurate
    return this.spawnPcm([...(startSec > 0 ? ["-ss", startSec.toFixed(3)] : []), "-i", filePath], audioFilter);
  }

  private spawnPcm(inputArgs: string[], audioFilter?: string | null): { stdout: Readable; process: ChildProcess; kill: () => void } {
    const ffmpeg = spawn("ffmpeg", pcmArgs(inputArgs, audioFilter), { shell: false });
    // An unread stderr pipe that fills up (a damaged file logs per frame) would stall ffmpeg
    ffmpeg.stderr.resume();
    return {
      stdout: ffmpeg.stdout,
      process: ffmpeg,
      kill: () => {
        try { ffmpeg.kill("SIGKILL"); } catch { }
      },
    };
  }
}

/** ffmpeg arguments for decoding to the bot's PCM format; without a filter they are exactly what they always were. */
export function pcmArgs(inputArgs: string[], audioFilter?: string | null): string[] {
  return [
    ...inputArgs,
    ...(audioFilter ? ["-af", audioFilter] : []),
    "-f", "s16le",
    "-acodec", "pcm_s16le",
    "-ar", String(SAMPLE_RATE),
    "-ac", String(CHANNELS),
    "-loglevel", "error",
    "pipe:1",
  ];
}
