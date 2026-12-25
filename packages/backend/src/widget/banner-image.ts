import type { Application } from 'express';
import axios from 'axios';
import { TSApiError } from '../middleware/error-handler.js';
import { detectImageType } from '../routes/icons.routes.js';
import { FtInitError, ftDownloadBytes } from '../ts-client/file-transfer.js';
import { initDownload } from '../utils/file-repository.js';
import { ssrfSafeAxiosOptions, validateUrl } from '../utils/url-validator.js';

// The pictures of the channel banners on the public page and the live widget (#604), fetched from
// TeamSpeak's file storage or from their https address by the manager itself, so a visitor's browser
// never contacts another host. The icons of channels and server groups come the same way (#671).

/** A bigger file is not shown; it is held in memory here. */
export const BANNER_MAX_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX_BYTES = 50 * 1024 * 1024;
/** After a failed connection (no SSH, transfer port blocked) the server is left alone this long, so a page full of banners does not wait for each one to time out. */
const RETRY_MS = 60_000;
const TRANSFER_TIMEOUT_MS = 5_000;
/** For the whole fetch from the web, redirects included. */
const WEB_TIMEOUT_MS = 8_000;
/**
 * Pause between two files of one connection: a cold page asks for all at once, a banner takes up to four
 * commands, and TeamSpeak shuts out an address that is not on its allowlist when too many come too fast.
 * Measured with icons alone (one command each): 120 ms was too fast, 250 ms was not. Banners and icons
 * therefore wait in the same queue.
 */
const SPACING_MS = 250;
/** TeamSpeak's error for too many commands. It names a wait of one second first; asking on without one made it ten minutes. */
const FLOODING = 524;
const FLOOD_PAUSE_MS = 3_000;
/** What an address gets that is shut out. */
const BANNED = 3329;
/** "Invalid file path": also the answer for an icon that is not in the pool. It takes TeamSpeak half a second, so it is not asked for every minute. */
const NO_SUCH_PATH = 2054;

/** Where a banner's picture is stored; `cid` need not be the channel that shows it. */
export interface BannerFile { configId: number; sid: number; cid: number; path: string; }
/** What a channel shows: a file on the TeamSpeak server or an https address. */
export type BannerSource = BannerFile | { url: string };
export interface Picture { data: Buffer; type: string; }
interface CacheEntry { image: Promise<Picture | null>; bytes: number; }
/** The picture is not to be shown; after any other error, which may pass, it is tried again sooner. */
class BannerRefused extends Error {}

const cache = new Map<string, CacheEntry>();
const queues = new Map<number, Promise<unknown>>();
const downUntil = new Map<number, number>();

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * The manager's query login reads every file, a visitor must not see more than a guest does in the
 * TeamSpeak client: nothing from a channel that needs more download power than a guest has, unless
 * the widget releases that channel (#637). (Files of password channels are left out before, see
 * addBanners.) Otherwise anyone who may edit one channel could publish the pictures of a locked one
 * by naming them as a banner.
 */
async function requireGuestPower(app: Application, { configId, sid, cid }: BannerFile): Promise<void> {
  const client = app.locals.connectionPool.getClient(configId);
  const permission = async (cmd: string, params: Record<string, string>, name: string): Promise<number> => {
    const rows = await client.execute(sid, cmd, { ...params, '-permsid': '' });
    return Number((Array.isArray(rows) ? rows : []).find((p: any) => p.permsid === name)?.permvalue ?? 0);
  };
  const needed = await permission('channelpermlist', { cid: String(cid) }, 'i_ft_needed_file_download_power');
  if (needed === 0) return;
  const info = await client.execute(sid, 'serverinfo');
  const guestGroup = String((Array.isArray(info) ? info[0] : info).virtualserver_default_server_group);
  // shortcut: a guest = the default server group; power given or taken by the default channel group is not looked at.
  const guest = await permission('servergrouppermlist', { sgid: guestGroup }, 'i_ft_file_download_power');
  if (needed < 0) throw new BannerRefused(`the channel's needed download power is ${needed}, which no guest meets, and the widget does not release it`);
  if (guest < needed) throw new BannerRefused(`the channel needs download power ${needed}, a guest has ${guest}, and the widget does not release it`);
}

function asPicture(data: Buffer): Picture {
  const type = detectImageType(data);
  if (!type) throw new BannerRefused('the file is not a picture');
  return { data, type };
}

async function load(app: Application, file: BannerFile): Promise<Picture> {
  const { ticket, host } = await initDownload({ app, ...file }, file.path);
  if (ticket.size > BANNER_MAX_BYTES) throw new BannerRefused(`the file has ${ticket.size} bytes, the limit is ${BANNER_MAX_BYTES}`);
  return asPicture(await ftDownloadBytes(host, ticket.port, ticket.ftkey, ticket.size, TRANSFER_TIMEOUT_MS));
}

/** Anyone who may edit a channel chooses this address, so it gets the rules for user-chosen URLs; https only at every hop, like the TeamSpeak client. */
async function loadFromWeb(url: string): Promise<Picture> {
  const { valid, error } = await validateUrl(url, { allowedProtocols: ['https:'] });
  if (!valid) throw new BannerRefused(error);
  const res = await axios.get<ArrayBuffer>(url, {
    ...ssrfSafeAxiosOptions,
    beforeRedirect: (options) => {
      ssrfSafeAxiosOptions.beforeRedirect(options);
      if (options.protocol !== 'https:') throw new Error('Redirect away from https blocked');
    },
    responseType: 'arraybuffer',
    signal: AbortSignal.timeout(WEB_TIMEOUT_MS),
    maxRedirects: 3,
    maxContentLength: BANNER_MAX_BYTES,
    headers: { Accept: 'image/*', 'User-Agent': 'ts6-orbit' },
  });
  return asPicture(Buffer.from(res.data));
}

/** The number of an answer by TeamSpeak itself, 0 for any other error. */
const codeOf = (err: unknown): number => (err instanceof FtInitError ? err.status : err instanceof TSApiError ? err.code : 0);

function reasonOf(err: any): string {
  if (axios.isCancel(err)) return `no answer within ${WEB_TIMEOUT_MS / 1000} s`;
  const code = codeOf(err);
  return code > 0 ? `TeamSpeak error ${code}: ${err.message}` : err.message || err.code || String(err);
}

/**
 * The picture of a banner, or null when there is none to show, with the reason in the log. Answers are
 * kept for a while, a null too, so each reason is logged once in that time. `released`: the asking
 * widget releases the channel the file is stored in; part of the key, as the answers serve all widgets.
 */
export function bannerImage(app: Application, source: BannerSource, released: boolean): Promise<Picture | null> {
  if ('url' in source) {
    // Of a web address only the host is logged: the rest may carry a token.
    return kept(source.url, `[Banner] picture from ${URL.parse(source.url)?.hostname ?? 'an unreadable address'}`, CACHE_TTL_MS, () => loadFromWeb(source.url));
  }
  const { configId, sid, cid, path } = source;
  return kept(`${configId}:${sid}:${cid}:${released}:${path}`, `[Banner] ${configId}/${sid}: ${path} of channel ${cid}`, CACHE_TTL_MS, async () => {
    if (!released) await requireGuestPower(app, source);
    return load(app, source);
  }, configId);
}

/** An icon of the server's icon pool, or null like a banner (#671). Its ID is the checksum of the file, so what is there once stays valid. */
export function iconImage(app: Application, configId: number, sid: number, iconId: number): Promise<Picture | null> {
  return kept(`${configId}:${sid}:icon:${iconId}`, `[Widget] ${configId}/${sid}: icon ${iconId}`, undefined, () => load(app, { configId, sid, cid: 0, path: `/icon_${iconId}` }), configId);
}

/** The answer for `key` from memory, or loaded: one after the other per connection in `queue`. A picture without `keepMs` stays until it has to make room. */
function kept(key: string, what: string, keepMs: number | undefined, fetch: () => Promise<Picture>, queue?: number): Promise<Picture | null> {
  const known = cache.get(key);
  if (known) return known.image;

  let ttl = keepMs;
  let asked = false;
  const attempt = async (configId: number): Promise<Picture | null> => {
    // Not logged for every picture: the line of the failure itself names the connection.
    if ((downUntil.get(configId) ?? 0) > Date.now()) { ttl = RETRY_MS; return null; }
    asked = true;
    try {
      return await fetch().catch(async (err) => {
        if (codeOf(err) !== FLOODING) throw err;
        await sleep(FLOOD_PAUSE_MS);
        return fetch();
      });
    } catch (err) {
      // TeamSpeak's own refusal concerns this file only (deleted, renamed), unless it has had enough; anything else the connection.
      const thisFile = err instanceof FtInitError || err instanceof TSApiError || err instanceof BannerRefused;
      if (!thisFile || [FLOODING, BANNED].includes(codeOf(err))) downUntil.set(configId, Date.now() + RETRY_MS);
      throw err;
    }
  };
  const failed = (err: unknown): null => {
    ttl = err instanceof BannerRefused || codeOf(err) === NO_SUCH_PATH ? CACHE_TTL_MS : RETRY_MS;
    console.warn(`${what} is not shown: ${reasonOf(err)}`);
    return null;
  };
  let loading: Promise<Picture | null>;
  if (queue === undefined) {
    // Outside the queue: a slow web host must not hold up the files of the TeamSpeak server.
    loading = fetch().catch(failed);
  } else {
    loading = (queues.get(queue) ?? Promise.resolve()).then(() => attempt(queue)).catch(failed);
    queues.set(queue, loading.then(() => (asked ? sleep(SPACING_MS) : undefined)));
  }

  const entry: CacheEntry = {
    bytes: 0,
    image: loading.then((image) => {
      entry.bytes = image?.data.length ?? 0;
      if (ttl !== undefined) setTimeout(() => { if (cache.get(key) === entry) cache.delete(key); }, ttl).unref();
      let total = 0;
      for (const e of cache.values()) total += e.bytes;
      for (const [k, e] of cache) {
        if (total <= CACHE_MAX_BYTES) break;
        if (e.bytes && e !== entry) { cache.delete(k); total -= e.bytes; }
      }
      return image;
    }),
  };
  cache.set(key, entry);
  return entry.image;
}
