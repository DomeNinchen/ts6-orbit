import type { PrismaClient, StreamSettings } from '../generated/prisma/client.js';
import { AppError } from '../middleware/error-handler.js';
import { STREAM_PRESETS, DEFAULT_PRESET } from '../voice/streaming/types.js';

/** A day is more than any "nobody is watching" patience makes sense for; it also keeps setTimeout well inside its range. */
export const IDLE_STOP_MAX_MINUTES = 1440;

/** How long a downloaded video may be: 15 minutes unless an admin raises it, at most 4 hours (it is downloaded in full first). */
export const DEFAULT_MAX_VIDEO_MINUTES = 15;
export const MAX_VIDEO_MAX_MINUTES = 240;

export interface StreamDefaults {
  preset: string;
  framerate: number;
  bitrate: string;
  /** Percent applied to the source's own audio level; 100 leaves it alone. */
  volume: number;
  /**
   * How many minutes a video stream may run with nobody watching before the bot
   * ends it; 0 keeps it running until someone stops it, which is how it always
   * behaved. Unlike the other fields this is no default for `!stream`, it is a
   * rule for a stream that is already running - it sits here because the
   * Streaming tab is where an admin looks for everything about video.
   */
  idleStopMinutes: number;
  /** Longest YouTube/Twitch video a stream accepts, in minutes (1 to MAX_VIDEO_MAX_MINUTES). */
  maxVideoMinutes: number;
  /** Whether `!play` and the web player accept a channel that is live right now (sound only). */
  liveAudioEnabled: boolean;
  /** Whether `!stream` and the Video tab accept a channel that is live right now (picture and sound). */
  liveVideoEnabled: boolean;
  /** Longest a live session may run before the bot ends it, in minutes; 0 = no limit. */
  liveMaxMinutes: number;
  /** How many video streams may run at once on this connection; 0 = only the limit of the whole manager counts. */
  maxStreams: number;
}

/** How many video streams may run at once in the whole manager: one unless an admin raises it. */
export const DEFAULT_VIDEO_STREAM_LIMIT = 1;
export const VIDEO_STREAM_LIMIT_MAX = 20;
const KEY_STREAM_LIMIT = 'video_stream_limit';

export const isValidVideoStreamLimit = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= VIDEO_STREAM_LIMIT_MAX;

export async function getVideoStreamLimit(prisma: PrismaClient): Promise<number> {
  const row = await prisma.appSetting.findUnique({ where: { key: KEY_STREAM_LIMIT } });
  const value = Number(row?.value);
  return isValidVideoStreamLimit(value) ? value : DEFAULT_VIDEO_STREAM_LIMIT;
}

export async function setVideoStreamLimit(prisma: PrismaClient, limit: number): Promise<void> {
  await prisma.appSetting.upsert({ where: { key: KEY_STREAM_LIMIT }, create: { key: KEY_STREAM_LIMIT, value: String(limit) }, update: { value: String(limit) } });
}

/**
 * What `!stream <url>` uses when the person typing it doesn't name a preset.
 *
 * The values that ship with the app suit a reasonably fast connection, which
 * is not everyone's - so they are only the starting point, and an admin can
 * move them in Settings -> Streaming. Resolution still comes from a preset
 * (the sidecar needs a concrete width and height, and the same three names
 * are what `!stream <url> 720p` accepts), but frame rate and bitrate are free
 * values, because those are what you actually want to trade away when the
 * upstream is the bottleneck.
 *
 * The values belong to the server connection (#596), not to a bot: how loud and how
 * heavy a stream may be is a matter of the community there. All connections still
 * share this machine's upstream and CPU.
 */
/**
 * Volume is deliberately low. A video carries whatever loudness its creator
 * mastered it at, which is routinely far above the level people speak at in a
 * TeamSpeak channel - so a stream at its own level arrives as a shout. Viewers
 * can always turn their own player up; they cannot turn down something that is
 * already clipping their ears.
 */
const BUILT_IN_VOLUME = 10;

export function builtInStreamDefaults(): StreamDefaults {
  const preset = STREAM_PRESETS[DEFAULT_PRESET];
  return {
    preset: DEFAULT_PRESET,
    framerate: preset.framerate,
    bitrate: preset.bitrate,
    volume: BUILT_IN_VOLUME,
    // Off: switching it on is a decision about the server's bandwidth, and a
    // stream that ends by itself is a surprise nobody asked for.
    idleStopMinutes: 0,
    maxVideoMinutes: DEFAULT_MAX_VIDEO_MINUTES,
    liveAudioEnabled: true,
    // Off: a live video is a transcode that runs until someone stops it
    liveVideoEnabled: false,
    liveMaxMinutes: 0,
    maxStreams: 0,
  };
}

/** What the music bots of one server connection stream with: its own row, or the shipped values as long as it has none. */
export async function getStreamDefaults(prisma: PrismaClient, serverConfigId: number): Promise<StreamDefaults> {
  const row: StreamSettings | null = await prisma.streamSettings.findUnique({ where: { serverConfigId } });
  const builtIn = builtInStreamDefaults();
  if (!row) return builtIn;
  const { serverConfigId: _id, ...stored } = row;
  // A stored preset that no longer exists (renamed or removed in an update)
  // falls back rather than reaching the sidecar as an unknown name.
  return stored.preset in STREAM_PRESETS ? stored : { ...stored, preset: builtIn.preset };
}

/** Bitrates are written the way ffmpeg wants them, e.g. `6000k` or `2M`. */
const BITRATE_PATTERN = /^\d{1,6}(k|K|m|M)?$/;

const wholeNumber = (min: number, max: number) => ({
  ok: (v: unknown) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max,
  must: `a whole number between ${min} and ${max}`,
});
const bool = { ok: (v: unknown) => typeof v === 'boolean', must: 'true or false' };

const RULES: Record<keyof StreamDefaults, { ok: (v: unknown) => boolean; must: string }> = {
  preset: { ok: (v) => typeof v === 'string' && Object.hasOwn(STREAM_PRESETS, v), must: `one of: ${Object.keys(STREAM_PRESETS).join(', ')}` },
  framerate: wholeNumber(1, 120),
  // Checked for shape, not for sanity: what a machine can actually push is
  // the admin's business, but a typo reaching ffmpeg as a bitrate argument
  // makes the stream fail to start with nothing useful in the UI.
  bitrate: { ok: (v) => typeof v === 'string' && BITRATE_PATTERN.test(v), must: 'like 6000k or 2M' },
  volume: wholeNumber(0, 100),
  idleStopMinutes: wholeNumber(0, IDLE_STOP_MAX_MINUTES),
  maxVideoMinutes: wholeNumber(1, MAX_VIDEO_MAX_MINUTES),
  liveAudioEnabled: bool,
  liveVideoEnabled: bool,
  liveMaxMinutes: wholeNumber(0, IDLE_STOP_MAX_MINUTES),
  maxStreams: wholeNumber(0, VIDEO_STREAM_LIMIT_MAX),
};

/** The settings a request names, checked. What it leaves out stays as it is, so a change can go to several connections without levelling the rest. */
export function parseStreamDefaults(body: unknown): Partial<StreamDefaults> {
  const changes: Record<string, unknown> = {};
  for (const [field, rule] of Object.entries(RULES)) {
    let value = (body as Record<string, unknown> | undefined)?.[field];
    if (value === undefined) continue;
    if (typeof value === 'string') value = value.trim();
    if (!rule.ok(value)) throw new AppError(400, `${field} must be ${rule.must}`);
    changes[field] = value;
  }
  if (Object.keys(changes).length === 0) throw new AppError(400, `Nothing to change: name at least one of ${Object.keys(RULES).join(', ')}`);
  return changes;
}

export async function setStreamDefaults(prisma: PrismaClient, serverConfigId: number, changes: Partial<StreamDefaults>): Promise<StreamDefaults> {
  await prisma.streamSettings.upsert({
    where: { serverConfigId },
    create: { serverConfigId, ...builtInStreamDefaults(), ...changes },
    update: changes,
  });
  return getStreamDefaults(prisma, serverConfigId);
}
