import type { Application } from 'express';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { iconImage, type Picture } from './banner-image.js';

const DEMUXER: Record<string, string> = {
  'image/png': 'png_pipe', 'image/jpeg': 'jpeg_pipe', 'image/gif': 'gif', 'image/webp': 'webp_pipe', 'image/svg+xml': 'svg_pipe',
};
/** Twice the size it is drawn in. */
const MAX_SIDE = 32;
/** A picture of that size takes 4.3 kB at most. */
const MAX_BYTES = 16 * 1024;
const TIMEOUT_MS = 5_000;
/** ffmpeg takes about 60 MB for an ordinary icon, but reserves 310 MB. */
const MEMORY_LIMIT = 1_000_000_000;
/** An icon that could not be converted is tried again after this long: the reason may have been a busy computer. */
const RETRY_MS = 10 * 60_000;
const MAX_KEPT = 1000;

const pngs = new Map<string, Promise<string | null>>();
let last: Promise<unknown> = Promise.resolve();

/**
 * An icon of the server's icon pool as a small PNG (data URI) for the widget's image (#671), or null when
 * there is none, with the reason in the log. Kept apart from the icon itself, which may have to make room:
 * no file is converted again just because it was fetched again.
 */
export function iconPng(app: Application, configId: number, sid: number, iconId: number): Promise<string | null> {
  const key = `${configId}:${sid}:${iconId}`;
  const known = pngs.get(key);
  if (known) return known;
  const png = iconImage(app, configId, sid, iconId).then((icon) => {
    if (!icon) { pngs.delete(key); return null; } // iconImage itself knows when to ask again
    const turn = last.then(() => smallPng(icon)).catch((err) => {
      const reason = err.killed ? `not finished within ${TIMEOUT_MS / 1000} s` : String(err.stderr ?? '').trim().split('\n')[0] || err.message;
      console.warn(`[Widget] ${configId}/${sid}: icon ${iconId} is left out of the widget image: ${reason}`);
      setTimeout(() => pngs.delete(key), RETRY_MS).unref();
      return null;
    });
    last = turn;
    return turn;
  });
  if (pngs.size >= MAX_KEPT) pngs.delete(pngs.keys().next().value!);
  pngs.set(key, png);
  return png;
}

/**
 * Whoever may upload icons decides what is in the file, and a crafted one can take all memory or time there
 * is. So ffmpeg reads it in a process of its own with a limit on both, and hands on nothing but the pixels.
 */
export async function smallPng({ data, type }: Picture): Promise<string> {
  const run = promisify(execFile)('prlimit', [
    `--as=${MEMORY_LIMIT}`, 'ffmpeg', '-v', 'error', '-threads', '1', '-filter_threads', '1',
    '-protocol_whitelist', 'pipe', '-max_pixels', String(2048 * 2048), '-f', DEMUXER[type],
    // The SVG reader takes the whole file as one frame and cannot tell its size from a pipe.
    ...(type === 'image/svg+xml' ? ['-frame_size', String(data.length)] : []),
    '-i', 'pipe:0', '-frames:v', '1',
    // sidedata: an embedded colour profile can be as big as the file, or far bigger once unpacked
    '-vf', `scale='min(${MAX_SIDE},iw)':'min(${MAX_SIDE},ih)':force_original_aspect_ratio=decrease,sidedata=mode=delete`,
    // one thread here too, else the memory it reserves grows with the number of CPUs
    '-pix_fmt', 'rgba', '-threads', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
  ], { encoding: 'buffer', timeout: TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: MAX_BYTES });
  run.child.stdin?.on('error', () => {}); // ffmpeg may stop reading early; its exit code tells
  run.child.stdin?.end(data);
  const { stdout } = await run;
  if (!stdout.length) throw new Error('ffmpeg gave no picture');
  return `data:image/png;base64,${stdout.toString('base64')}`;
}
