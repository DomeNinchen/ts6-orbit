import { spawn } from "child_process";
import path from "path";
import fs from "fs";
import { validateUrl, refusedUrlError } from "../../utils/url-validator.js";
import { AppError } from "../../middleware/error-handler.js";
import { classifyYtDlpError, liveDisplayInfo, ytDlpFailure, ytDlpMissing } from "./live-source.js";
import type { QueueItem } from "../playlist/queue.js";

export interface YouTubeInfo {
  id: string;
  title: string;
  artist: string;
  duration: number; // seconds
  thumbnail: string;
  url: string;
  /** Broadcasting right now: nothing was downloaded, it plays as a stream (see liveOrDownloadedItem). */
  isLive?: boolean;
}

/** The queue entry for what downloadYouTube returned: a file to play, or a live page the bot streams. */
export function liveOrDownloadedItem(filePath: string, info: YouTubeInfo): QueueItem {
  if (info.isLive) {
    return { id: `live_${info.id}`, title: info.title, artist: info.artist, filePath: '', source: 'live', sourceUrl: info.url, streamUrl: info.url, ...(info.thumbnail ? { thumbnail: info.thumbnail } : {}), liveInfoAt: Date.now() };
  }
  return { id: `yt_${info.id}`, title: info.title, artist: info.artist, duration: info.duration, filePath, source: 'youtube', sourceUrl: info.url };
}

export interface YouTubeSearchResult {
  id: string;
  title: string;
  artist: string;
  duration: number;
  thumbnail: string;
}

// Shared cookie file path (set from settings)
let ytCookieFile: string | null = null;

export function setYtCookieFile(filePath: string | null): void {
  ytCookieFile = filePath;
}

export function getYtCookieFile(): string | null {
  return ytCookieFile;
}

export function getCookieArgs(): string[] {
  const args: string[] = ["--remote-components", "ejs:github"];
  if (ytCookieFile) {
    args.push("--cookies", ytCookieFile);
  }
  return args;
}

/**
 * Whether the configured cookie file is still actually accepted by YouTube,
 * not just present on disk. Google/YouTube auth cookies rotate over time;
 * yt-dlp tries to write rotated values back to the same file, but that only
 * keeps working if this file stays the one live session touching it - a
 * snapshot re-exported once and never revisited can quietly go stale while
 * still sitting there as a normal-looking file. Tests by requesting the
 * account's own "Watch Later" playlist (`list=WL`), which only resolves at
 * all when logged in as that account - confirmed for real (no cookies at
 * all): yt-dlp fails with "YouTube said: The playlist does not exist.",
 * distinct from any other kind of failure. Those say nothing about the
 * cookies, so they reject with their own reason instead.
 */
export function checkCookiesValid(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (!ytCookieFile) return resolve(false);

    const proc = spawn("yt-dlp", [
      ...getCookieArgs(),
      "--flat-playlist",
      "--dump-single-json",
      "--no-warnings",
      "--playlist-items", "1",
      "https://www.youtube.com/playlist?list=WL",
    ], { shell: false });

    let stderr = "";
    proc.stdout.resume();
    proc.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    proc.on("close", (code) => {
      if (code === 0) return resolve(true);
      const failure = cookieCheckFailure(stderr, code);
      if (failure) reject(failure); else resolve(false);
    });
    proc.on("error", (err) => reject(ytDlpMissing(err)));
  });
}

/** What a failed cookie check means: null when YouTube turned the cookies down, else why it could not tell. */
export function cookieCheckFailure(stderr: string, exitCode: number | null): AppError | null {
  if (stderr.includes("does not look like a Netscape format")) return new AppError(400, "This is not a cookies.txt file in Netscape format", undefined, "COOKIE_FILE_INVALID");
  if (/playlist does not exist/i.test(stderr) || classifyYtDlpError(stderr) === "login") return null;
  return ytDlpFailure(stderr, exitCode);
}

/**
 * yt-dlp fetches whatever URL it is given (its generic extractor reads any web page), so a URL from
 * a user goes through the same SSRF check as radio and video sources first. A `ytsearch...:` query
 * is not a URL and only ever asks YouTube. The message names no address: it can end up in a
 * TeamSpeak chat, and the internal address a name resolves to is nobody's business there.
 */
async function assertPublicSource(url: string): Promise<void> {
  if (/^ytsearch\d*:/.test(url)) return;
  const check = await validateUrl(url, { allowedProtocols: ['http:', 'https:'] });
  if (!check.valid) throw refusedUrlError(check.error);
}

/**
 * Download audio from a YouTube URL using yt-dlp
 */
export async function downloadYouTube(url: string, outputDir: string, opts: { allowLive?: boolean } = {}): Promise<{ filePath: string; info: YouTubeInfo }> {
  await assertPublicSource(url);
  return new Promise((resolve, reject) => {
    const outputTemplate = path.join(outputDir, "%(id)s.%(ext)s");

    // First get info
    const infoProc = spawn("yt-dlp", [
        ...getCookieArgs(),
        "--dump-json",
      "--no-playlist",
      // "--" stops option parsing: without it a `url` that begins with "-"
      // (e.g. "--config-locations=...") would be read as a yt-dlp option, not
      // a URL, and could run arbitrary commands via yt-dlp's own flags.
      "--",
      url,
    ], { shell: false });

    let infoJson = "";
    let infoErr = "";
    infoProc.stdout.on("data", (chunk: Buffer) => {
      infoJson += chunk.toString();
    });
    infoProc.stderr.on("data", (chunk: Buffer) => {
      infoErr += chunk.toString();
    });

    infoProc.on("close", (code) => {
      if (code !== 0) {
        return reject(ytDlpFailure(infoErr, code));
      }

      let parsed: any;
      try {
        parsed = JSON.parse(infoJson);
      } catch {
        return reject(new AppError(502, "yt-dlp gave an answer the manager could not read"));
      }

      const info: YouTubeInfo = {
        id: parsed.id,
        title: parsed.title || "Unknown",
        artist: parsed.uploader || parsed.channel || "Unknown",
        duration: parsed.duration || 0,
        thumbnail: parsed.thumbnail || "",
        // parsed.webpage_url is the real, resolved video URL - falls back to
        // the input only if yt-dlp somehow didn't report it. Matters when
        // `url` was a ytsearch:... query rather than an actual link.
        url: parsed.webpage_url || url,
      };

      // A live download never ends (yt-dlp records until the broadcast stops), so it is never started
      if (parsed.is_live === true) {
        if (!opts.allowLive) return reject(new AppError(400, 'This is a live stream - it can be played, but not saved to the library', undefined, 'SOURCE_IS_LIVE'));
        // The stream's own title and channel (Twitch keeps it in the description), see liveDisplayInfo
        return resolve({ filePath: '', info: { ...info, ...liveDisplayInfo(parsed), isLive: true } });
      }

      const expectedPath = path.join(outputDir, `${info.id}.opus`);

      // Check if already downloaded
      if (fs.existsSync(expectedPath)) {
        return resolve({ filePath: expectedPath, info });
      }

      // Download audio only
      const dlProc = spawn("yt-dlp", [
        ...getCookieArgs(),
        "-x",                       // extract audio
        "--audio-format", "opus",   // opus format (native for TS3)
        "--audio-quality", "0",     // best quality
        "--no-playlist",
        "-o", outputTemplate,
        "--", // stop option parsing, see the info-step spawn above
        url,
      ], { shell: false });

      let dlErr = "";
      dlProc.stderr.on("data", (chunk: Buffer) => {
        dlErr += chunk.toString();
      });

      dlProc.on("close", (dlCode) => {
        if (dlCode !== 0) {
          return reject(ytDlpFailure(dlErr, dlCode));
        }

        // yt-dlp may use different extensions, find the actual file
        const files = fs.readdirSync(outputDir).filter((f) => f.startsWith(info.id));
        if (files.length === 0) {
          return reject(new AppError(502, "yt-dlp finished without an audio file"));
        }

        const filePath = path.join(outputDir, files[files.length - 1]);
        resolve({ filePath, info });
      });

      dlProc.on("error", (err) => {
        reject(ytDlpMissing(err));
      });
    });

    infoProc.on("error", (err) => {
      reject(ytDlpMissing(err));
    });
  });
}

/**
 * Get info about a YouTube URL (single video or playlist).
 * Returns type ('video' or 'playlist') and array of items.
 */
export async function getYouTubeUrlInfo(url: string): Promise<{ type: 'video' | 'playlist'; items: YouTubeSearchResult[] }> {
  await assertPublicSource(url);
  return new Promise((resolve, reject) => {
    const proc = spawn("yt-dlp", [
        ...getCookieArgs(),
        "--dump-json",
      "--flat-playlist",
      "--no-download",
      "--", // stop option parsing, see downloadYouTube
      url,
    ], { shell: false });

    let output = "";
    let stderr = "";
    proc.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on("close", (code) => {
      if (code !== 0) {
        return reject(ytDlpFailure(stderr, code));
      }

      try {
        const lines = output.trim().split("\n").filter(Boolean);
        const items: YouTubeSearchResult[] = lines.map((line) => {
          const parsed = JSON.parse(line);
          return {
            id: parsed.id,
            title: parsed.title || "Unknown",
            artist: parsed.uploader || parsed.channel || "Unknown",
            duration: parsed.duration || 0,
            thumbnail: parsed.thumbnails?.[0]?.url || parsed.thumbnail || "",
          };
        });

        const type = items.length > 1 ? 'playlist' : 'video';
        resolve({ type, items });
      } catch {
        reject(new AppError(502, "yt-dlp gave an answer the manager could not read"));
      }
    });

    proc.on("error", (err) => {
      reject(ytDlpMissing(err));
    });
  });
}

/**
 * Search YouTube using yt-dlp
 */
export function searchYouTube(query: string, maxResults: number = 10): Promise<YouTubeSearchResult[]> {
  return new Promise((resolve, reject) => {
    const proc = spawn("yt-dlp", [
        ...getCookieArgs(),
        `ytsearch${maxResults}:${query}`,
      "--dump-json",
      "--flat-playlist",
      "--no-download",
    ], { shell: false });

    let output = "";
    let stderr = "";
    proc.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on("close", (code) => {
      if (code !== 0) {
        return reject(ytDlpFailure(stderr, code));
      }

      try {
        // yt-dlp outputs one JSON object per line
        const results = output
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const parsed = JSON.parse(line);
            return {
              id: parsed.id,
              title: parsed.title || "Unknown",
              artist: parsed.uploader || parsed.channel || "Unknown",
              duration: parsed.duration || 0,
              thumbnail: parsed.thumbnails?.[0]?.url || "",
            };
          });

        resolve(results);
      } catch {
        resolve([]);
      }
    });

    proc.on("error", (err) => {
      reject(ytDlpMissing(err));
    });
  });
}
