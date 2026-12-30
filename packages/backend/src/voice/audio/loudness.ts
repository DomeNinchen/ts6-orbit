import { spawn } from "child_process";
import fs from "fs";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { validateUrl } from "../../utils/url-validator.js";
import type { QueueItem } from "../playlist/queue.js";

/**
 * Loudness normalization (#71). Every song and radio station is measured once
 * (EBU R128 integrated loudness + true peak) and stored; playback then applies
 * one constant gain towards the bot's target, and a limiter only when that gain
 * would push the peaks above -1.5 dBTP. Measured on ffmpeg 7.1.6 against
 * single-pass loudnorm and dynaudnorm: no pumping, ~1 % of a core, no extra
 * start delay - the live filters pumped by 7-23 dB or delayed a radio start by
 * 2.6-15.6 s. Live streams (Twitch/Kick/YouTube live) are never normalized.
 */

export interface LoudnessMeasurement {
  lufs: number;
  truePeakDb: number;
}

/** Ceiling for the peaks after the gain, dBTP. */
const PEAK_CEILING_DB = -1.5;
/** A radio station is measured over its first minute; its loudness barely drifts (<= 0.6 LU in tests). */
const RADIO_MEASURE_SECONDS = 60;
/** Gains this small are not worth a filter. */
const MIN_GAIN_DB = 0.05;
/** Bounds for the per-bot target, LUFS. */
export const LOUDNESS_TARGET_MIN = -30;
export const LOUDNESS_TARGET_MAX = -6;

/**
 * The ffmpeg audio filter that brings a measured track to `targetLufs`, or null
 * when nothing needs changing. Silence (no measurable loudness) stays as it is.
 */
export function loudnessFilter(m: LoudnessMeasurement, targetLufs: number): string | null {
  if (!Number.isFinite(m.lufs) || !Number.isFinite(m.truePeakDb) || m.lufs < -70) return null;
  const gain = targetLufs - m.lufs;
  if (Math.abs(gain) < MIN_GAIN_DB) return null;
  const volume = `volume=${gain.toFixed(2)}dB`;
  // level=false: the limiter only holds the peaks down, it never adds gain of its own
  if (m.truePeakDb + gain > PEAK_CEILING_DB) {
    return `${volume},alimiter=limit=${dbToLinear(PEAK_CEILING_DB).toFixed(4)}:level=false`;
  }
  return volume;
}

function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

/** Reads the integrated loudness and true peak from the summary ffmpeg's ebur128 filter prints at the end. */
export function parseEbur128Summary(stderr: string): LoudnessMeasurement | null {
  const at = stderr.lastIndexOf("Summary:");
  if (at < 0) return null;
  const summary = stderr.slice(at);
  const lufs = summary.match(/I:\s+(-?[\d.]+|-inf) LUFS/);
  const peak = summary.match(/True peak:\s+Peak:\s+(-?[\d.]+|-inf) dBFS/);
  if (!lufs || !peak) return null;
  const num = (s: string) => (s === "-inf" ? -Infinity : Number.parseFloat(s));
  return { lufs: num(lufs[1]), truePeakDb: num(peak[1]) };
}

function runEbur128(inputArgs: string[]): Promise<LoudnessMeasurement | null> {
  return new Promise((resolve) => {
    const proc = spawn("ffmpeg", [
      "-nostdin", "-hide_banner", "-nostats",
      ...inputArgs,
      "-vn", "-af", "ebur128=peak=true", "-f", "null", "-",
    ], { shell: false });
    let err = "";
    proc.stderr.on("data", (d: Buffer) => {
      err += d.toString();
      // ebur128 logs a line per 100 ms; only the summary at the end is needed
      if (err.length > 64_000) err = err.slice(-16_000);
    });
    proc.on("error", () => resolve(null));
    proc.on("close", (code) => resolve(code === 0 ? parseEbur128Summary(err) : null));
  });
}

export function measureFile(filePath: string): Promise<LoudnessMeasurement | null> {
  return runEbur128(["-i", filePath]);
}

export async function measureStream(url: string): Promise<LoudnessMeasurement | null> {
  const check = await validateUrl(url, { allowedProtocols: ["http:", "https:"] });
  if (!check.valid) return null;
  return runEbur128(["-t", String(RADIO_MEASURE_SECONDS), "-i", url]);
}

/** Stored measurements, measured on demand; a key measured twice at once is measured once. */
export class LoudnessStore {
  private inFlight = new Map<string, Promise<LoudnessMeasurement | null>>();

  constructor(private prisma: PrismaClient) {}

  /**
   * The filter for a queue entry. A file is measured before its first play
   * (~0.3 s per minute of audio); a radio station plays unchanged until its one
   * minute of measuring, started here in the background, has been stored.
   */
  async filterFor(item: QueueItem, targetLufs: number): Promise<string | null> {
    if (item.source === "live") return null;
    if (item.streamUrl) {
      const stored = await this.storedForStream(item.streamUrl);
      if (!stored) void this.measureStream(item.streamUrl);
      return stored ? loudnessFilter(stored, targetLufs) : null;
    }
    const m = await this.forFile(item.filePath);
    return m ? loudnessFilter(m, targetLufs) : null;
  }

  /** The stored value for a file, measuring it first when it is new or was replaced. */
  async forFile(filePath: string): Promise<LoudnessMeasurement | null> {
    let mtime: number;
    try { mtime = fs.statSync(filePath).mtimeMs; } catch { return null; }
    const row = await this.prisma.audioLoudness.findUnique({ where: { key: filePath } });
    if (row && row.fileMtimeMs === mtime) return row;
    return this.once(filePath, async () => {
      const m = await measureFile(filePath);
      if (m) await this.save(filePath, m, mtime);
      return m;
    });
  }

  /** The stored value for a radio station; null (play it unchanged) until it has been measured. */
  async storedForStream(url: string): Promise<LoudnessMeasurement | null> {
    return this.prisma.audioLoudness.findUnique({ where: { key: url } });
  }

  /** Measures a radio station (one minute of it) unless that is already stored or running. */
  async measureStream(url: string): Promise<LoudnessMeasurement | null> {
    return this.once(url, async () => {
      const row = await this.storedForStream(url);
      if (row) return row;
      const m = await measureStream(url);
      if (m) await this.save(url, m, null);
      return m;
    });
  }

  private once(key: string, fn: () => Promise<LoudnessMeasurement | null>): Promise<LoudnessMeasurement | null> {
    const running = this.inFlight.get(key);
    if (running) return running;
    const p = fn().catch((err) => {
      console.warn(`[Loudness] Measuring ${key} failed: ${err?.message ?? err}`);
      return null;
    }).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, p);
    return p;
  }

  private async save(key: string, m: LoudnessMeasurement, fileMtimeMs: number | null): Promise<void> {
    // -inf (pure silence) cannot be stored as a number; such a track simply gets no filter
    const lufs = Number.isFinite(m.lufs) ? m.lufs : -100;
    const truePeakDb = Number.isFinite(m.truePeakDb) ? m.truePeakDb : -100;
    const data = { lufs, truePeakDb, fileMtimeMs, measuredAt: new Date() };
    await this.prisma.audioLoudness.upsert({ where: { key }, create: { key, ...data }, update: data });
  }
}

export interface LoudnessBackfillStatus {
  running: boolean;
  done: number;
  total: number;
}

/**
 * Measures the library (audio songs) and the radio stations that have no stored
 * value yet, one at a time with a pause in between, but only while at least one
 * bot has normalization switched on - nobody else needs the values.
 */
export class LoudnessBackfill {
  private status: LoudnessBackfillStatus = { running: false, done: 0, total: 0 };

  constructor(private prisma: PrismaClient, private store: LoudnessStore, private pauseMs = 1000) {}

  getStatus(): LoudnessBackfillStatus {
    return { ...this.status };
  }

  /** Starts a run unless one is going; safe to call whenever a bot switches normalization on. */
  start(): void {
    if (this.status.running) return;
    this.run().catch((err) => {
      console.warn(`[Loudness] Backfill stopped: ${err?.message ?? err}`);
      this.status.running = false;
    });
  }

  private async run(): Promise<void> {
    if ((await this.prisma.musicBot.count({ where: { normalizeLoudness: true } })) === 0) return;
    const measured = new Set((await this.prisma.audioLoudness.findMany({ select: { key: true } })).map((r) => r.key));
    const songs = await this.prisma.song.findMany({ where: { mediaType: "audio" }, select: { filePath: true } });
    const stations = await this.prisma.radioStation.findMany({ select: { url: true } });
    const todo = [
      ...new Set(songs.map((s) => s.filePath)),
    ].filter((k) => !measured.has(k)).map((k) => ({ key: k, stream: false }))
      .concat([...new Set(stations.map((s) => s.url))].filter((k) => !measured.has(k)).map((k) => ({ key: k, stream: true })));
    this.status = { running: true, done: 0, total: todo.length };
    if (todo.length) console.log(`[Loudness] Measuring ${todo.length} song(s)/station(s) in the background`);
    for (const item of todo) {
      if (item.stream) await this.store.measureStream(item.key);
      else await this.store.forFile(item.key);
      this.status.done++;
      await new Promise((r) => setTimeout(r, this.pauseMs));
    }
    this.status.running = false;
  }
}
