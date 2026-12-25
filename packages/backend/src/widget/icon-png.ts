import { execFile } from 'node:child_process';
import type { Picture } from './banner-image.js';

const DEMUXER: Record<string, string> = {
  'image/png': 'png_pipe', 'image/jpeg': 'jpeg_pipe', 'image/gif': 'gif', 'image/webp': 'webp_pipe', 'image/svg+xml': 'svg_pipe',
};
/** Twice the size it is drawn in. */
const MAX_SIDE = 32;
const TIMEOUT_MS = 5_000;
/** ffmpeg takes about 60 MB for an ordinary icon, but reserves up to 740 MB. */
const MEMORY_LIMIT = 1_000_000_000;

const converted = new WeakMap<Picture, Promise<string | null>>();
let last: Promise<unknown> = Promise.resolve();

/**
 * An icon as a small PNG (data URI) for the widget's image (#671), null when it cannot be read, with the
 * reason in the log. Whoever may upload icons decides what is in the file, and a crafted one can take all
 * memory or time there is. So ffmpeg reads it in a process of its own, with a limit on both, one at a time.
 */
export function iconPng(icon: Picture, iconId: number): Promise<string | null> {
  let png = converted.get(icon);
  if (!png) {
    png = last.then(() => convert(icon, iconId));
    last = png;
    converted.set(icon, png);
  }
  return png;
}

function convert({ data, type }: Picture, iconId: number): Promise<string | null> {
  return new Promise((resolve) => {
    const child = execFile('prlimit', [
      `--as=${MEMORY_LIMIT}`, 'ffmpeg', '-v', 'error', '-threads', '1', '-filter_threads', '1',
      '-protocol_whitelist', 'pipe', '-max_pixels', String(2048 * 2048), '-f', DEMUXER[type],
      // The SVG reader takes the whole file as one frame and cannot tell its size from a pipe.
      ...(type === 'image/svg+xml' ? ['-frame_size', String(data.length)] : []),
      '-i', 'pipe:0', '-frames:v', '1',
      '-vf', `scale='min(${MAX_SIDE},iw)':'min(${MAX_SIDE},ih)':force_original_aspect_ratio=decrease`,
      '-pix_fmt', 'rgba', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
    ], { encoding: 'buffer', timeout: TIMEOUT_MS, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
      if (!err && stdout.length) return resolve(`data:image/png;base64,${stdout.toString('base64')}`);
      const reason = err?.killed ? `not finished within ${TIMEOUT_MS / 1000} s` : stderr.toString().trim().split('\n')[0] || err?.message || 'ffmpeg gave no picture';
      console.warn(`[Widget] icon ${iconId} is left out of the widget image: ${reason}`);
      resolve(null);
    });
    child.stdin?.on('error', () => {}); // ffmpeg may stop reading early; its exit code tells
    child.stdin?.end(data);
  });
}
