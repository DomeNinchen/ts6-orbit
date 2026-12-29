import path from 'path';
import type { MusicBlockKind } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../middleware/error-handler.js';
import { MUSIC_DIR } from './audio/media-dirs.js';

// The blocklist of a server connection (#704): words in title or artist, sites, YouTube channels and exact
// links. Every way a title reaches a bot asks it before the title is downloaded or queued.

/** What is known about a title before it is queued. Radio stations have no texts: their titles change while they play. */
export interface TrackFacts {
  texts?: (string | null | undefined)[];
  urls?: (string | null | undefined)[];
  /** Channel id, handle and name, whichever are known. */
  channels?: (string | null | undefined)[];
}

export interface BlockEntry {
  kind: string;
  value: string;
}

const WILDCARDS_MAX = 3;
const VALUE_MAX = 300;
/** Only the start of a longer title is searched: a page can name itself anything, and wildcards get slow on long texts. */
const TEXT_MAX = 200;
const YOUTUBE_HOST = /^(?:(?:www|m|music)\.)?(?:youtube\.com|youtube-nocookie\.com)$/;

const fold = (s: string) => s.normalize('NFKC').toLowerCase();

function parseUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

function youTubeId(url: URL): string | null {
  const [first, second] = url.pathname.split('/').filter(Boolean);
  let id: string | null | undefined = null;
  if (url.hostname === 'youtu.be') id = first;
  else if (YOUTUBE_HOST.test(url.hostname)) id = first === 'watch' ? url.searchParams.get('v') : ['shorts', 'live', 'embed'].includes(first) ? second : null;
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

/** One spelling per link: every form of a YouTube link becomes the same address. Null when it is no http(s) link. */
export function linkKey(raw: string): string | null {
  const url = parseUrl(raw.trim());
  if (!url) return null;
  const id = youTubeId(url);
  if (id) return `https://www.youtube.com/watch?v=${id}`;
  let { pathname } = url;
  while (pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  return `https://${url.host.replace(/^www\./, '')}${pathname}${url.search}`;
}

function siteOf(url: URL): string {
  const host = url.hostname.replace(/^www\./, '').replace(/\.$/, '');
  return host === 'youtu.be' || host === 'youtube-nocookie.com' ? 'youtube.com' : host;
}

/** The form an entry is stored in; an AppError says what is wrong with the input. */
export function normalizeBlockValue(kind: MusicBlockKind, raw: string): string {
  const text = raw.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (!text) throw new AppError(400, 'The entry is empty', undefined, 'BLOCK_VALUE_EMPTY');
  if (text.length > VALUE_MAX) throw new AppError(400, `The entry is longer than ${VALUE_MAX} characters`, String(VALUE_MAX), 'BLOCK_VALUE_LONG');
  switch (kind) {
    case 'word': {
      const word = text.toLowerCase().replace(/\*+/g, '*');
      if (!/[\p{L}\p{N}]/u.test(word)) throw new AppError(400, 'A blocked word needs at least one letter or digit', undefined, 'BLOCK_WORD_EMPTY');
      if (word.split('*').length - 1 > WILDCARDS_MAX) throw new AppError(400, `At most ${WILDCARDS_MAX} * per entry`, String(WILDCARDS_MAX), 'BLOCK_WORD_WILDCARDS');
      return word;
    }
    case 'domain': {
      const url = parseUrl(/^https?:\/\//i.test(text) ? text : `http://${text.replace(/^\*\./, '')}`);
      const site = url && siteOf(url);
      if (!site || !/^[^.]+(?:\.[^.]+)+$/.test(site)) throw new AppError(400, 'This is not a site address like example.com', undefined, 'BLOCK_DOMAIN_INVALID');
      return site;
    }
    case 'channel': {
      const url = parseUrl(text) ?? (/^(?:www\.|m\.)?youtube\.com\//i.test(text) ? parseUrl(`https://${text}`) : null);
      if (!url) return text;
      const [first, second] = url.pathname.split('/').filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
      const channel = !YOUTUBE_HOST.test(url.hostname) ? null : first?.startsWith('@') ? first : first === 'channel' ? second : null;
      if (!channel) throw new AppError(400, 'Use the channel address with @handle or /channel/UC..., the @handle itself, or the exact channel name', undefined, 'BLOCK_CHANNEL_INVALID');
      return channel;
    }
    case 'url': {
      const key = linkKey(text);
      if (!key) throw new AppError(400, 'This is not a link starting with http:// or https://', undefined, 'BLOCK_URL_INVALID');
      return key;
    }
  }
}

/** Whole words, whatever their case; * stands for any letters and digits, also none. */
function wordPattern(word: string): RegExp {
  const body = word.split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+'))
    .join('[\\p{L}\\p{N}\\p{M}]*');
  return new RegExp(`(?<![\\p{L}\\p{N}\\p{M}])${body}(?![\\p{L}\\p{N}\\p{M}])`, 'u');
}

const REASONS: Record<MusicBlockKind, (value: string) => string> = {
  word: (v) => `blocked word "${v}"`,
  domain: (v) => `blocked site ${v}`,
  channel: (v) => `blocked channel "${v}"`,
  url: () => 'this link is blocked',
};

export class Blocklist {
  private words: { entry: BlockEntry; pattern: RegExp }[];

  constructor(private entries: BlockEntry[]) {
    this.words = entries.filter((e) => e.kind === 'word').map((entry) => ({ entry, pattern: wordPattern(entry.value) }));
  }

  /** False when there is nothing to look a title up for. */
  get active(): boolean {
    return this.entries.length > 0;
  }

  /** The first entry a title falls under, or null. */
  find(facts: TrackFacts): BlockEntry | null {
    if (!this.active) return null;
    const known = (list: TrackFacts['texts']) => (list ?? []).filter((s): s is string => !!s);
    const texts = known(facts.texts).map((s) => fold(s.slice(0, TEXT_MAX)));
    const urls = known(facts.urls);
    const keys = new Set(urls.map(linkKey));
    const sites = urls.map(parseUrl).filter((u) => u !== null).map(siteOf);
    const channels = new Set(known(facts.channels).map((c) => fold(c.trim())));
    return this.words.find(({ pattern }) => texts.some((t) => pattern.test(t)))?.entry
      ?? this.entries.find(({ kind, value }) =>
        (kind === 'domain' && sites.some((s) => s === value || s.endsWith(`.${value}`)))
        || (kind === 'channel' && channels.has(fold(value)))
        || (kind === 'url' && keys.has(value)))
      ?? null;
  }

  /** Refuses a blocked title with the reason. */
  check(facts: TrackFacts): void {
    const hit = this.find(facts);
    if (!hit) return;
    const kind = hit.kind as MusicBlockKind;
    throw new AppError(403, `This title is blocked on this server: ${REASONS[kind](hit.value)}`, hit.value, `MUSIC_BLOCKED_${kind.toUpperCase()}`);
  }
}

export const NO_BLOCKLIST = new Blocklist([]);

export async function loadBlocklist(prisma: PrismaClient, serverConfigId: number): Promise<Blocklist> {
  return new Blocklist(await prisma.musicBlockEntry.findMany({ where: { serverConfigId }, select: { kind: true, value: true }, orderBy: { id: 'asc' } }));
}

/** A song of the library. One kept from an earlier request has no link, but its file is named after the video. */
export function songFacts(song: { title: string; artist: string | null; sourceUrl: string | null; filePath: string; channelId?: string | null; channelHandle?: string | null }): TrackFacts {
  const name = path.parse(song.filePath);
  const cached = name.dir === path.normalize(MUSIC_DIR) && /^[\w-]{11}$/.test(name.name) ? `https://www.youtube.com/watch?v=${name.name}` : null;
  const url = song.sourceUrl ?? cached;
  return { texts: [song.title, song.artist], urls: [url], channels: url ? [song.channelId, song.channelHandle, song.artist] : [] };
}

export const stationFacts = (station: { url: string }): TrackFacts => ({ urls: [station.url] });
