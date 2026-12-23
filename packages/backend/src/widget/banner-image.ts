import type { Application } from 'express';
import axios from 'axios';
import { TSApiError } from '../middleware/error-handler.js';
import { detectImageType } from '../routes/icons.routes.js';
import { FtInitError, ftDownloadBytes } from '../ts-client/file-transfer.js';
import { initDownload } from '../utils/file-repository.js';
import { ssrfSafeAxiosOptions, validateUrl } from '../utils/url-validator.js';

// The pictures of the channel banners on the public page and the live widget (#604), fetched from
// TeamSpeak's file storage or from their https address by the manager itself, so a visitor's browser
// never contacts another host.

/** A bigger file is not shown; it is held in memory here. */
export const BANNER_MAX_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX_BYTES = 50 * 1024 * 1024;
/** After a failed connection (no SSH, transfer port blocked) the server is left alone this long, so a page full of banners does not wait for each one to time out. */
const RETRY_MS = 60_000;
const TRANSFER_TIMEOUT_MS = 5_000;
/** For the whole fetch from the web, redirects included. */
const WEB_TIMEOUT_MS = 8_000;
/** Pause between two banners of one connection: a cold page asks for all at once, each takes up to four commands, and TeamSpeak bans an address that is not on its allowlist after 50 commands in 3 seconds. */
const SPACING_MS = 250;

/** Where a banner's picture is stored; `cid` need not be the channel that shows it. */
export interface BannerFile { configId: number; sid: number; cid: number; path: string; }
/** What a channel shows: a file on the TeamSpeak server or an https address. */
export type BannerSource = BannerFile | { url: string };
interface BannerImage { data: Buffer; type: string; }
interface CacheEntry { image: Promise<BannerImage | null>; bytes: number; }

const cache = new Map<string, CacheEntry>();
const queues = new Map<number, Promise<unknown>>();
const downUntil = new Map<number, number>();

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * The manager's query login reads every file, a visitor must not see more than a guest does in the
 * TeamSpeak client: nothing from a channel that needs more download power than a guest has. (Files
 * of password channels are left out before, see fetchWidgetData.) Otherwise anyone who may edit one
 * channel could publish the pictures of a locked one by naming them as a banner.
 */
async function guestMayDownload(app: Application, { configId, sid, cid }: BannerFile): Promise<boolean> {
  const client = app.locals.connectionPool.getClient(configId);
  const permission = async (cmd: string, params: Record<string, string>, name: string): Promise<number> => {
    const rows = await client.execute(sid, cmd, { ...params, '-permsid': '' });
    return Number((Array.isArray(rows) ? rows : []).find((p: any) => p.permsid === name)?.permvalue ?? 0);
  };
  const needed = await permission('channelpermlist', { cid: String(cid) }, 'i_ft_needed_file_download_power');
  if (needed === 0) return true;
  const info = await client.execute(sid, 'serverinfo');
  const guestGroup = String((Array.isArray(info) ? info[0] : info).virtualserver_default_server_group);
  // shortcut: a guest = the default server group; power given or taken by the default channel group is not looked at.
  return needed > 0 && await permission('servergrouppermlist', { sgid: guestGroup }, 'i_ft_file_download_power') >= needed;
}

async function load(app: Application, file: BannerFile): Promise<BannerImage | null> {
  if (!await guestMayDownload(app, file)) return null;
  const { ticket, host } = await initDownload({ app, ...file }, file.path);
  if (ticket.size > BANNER_MAX_BYTES) return null;
  const data = await ftDownloadBytes(host, ticket.port, ticket.ftkey, ticket.size, TRANSFER_TIMEOUT_MS);
  const type = detectImageType(data);
  return type ? { data, type } : null;
}

/** Anyone who may edit a channel chooses this address, so it gets the rules for user-chosen URLs; https only at every hop, like the TeamSpeak client. */
async function loadFromWeb(url: string): Promise<BannerImage | null> {
  if (!(await validateUrl(url, { allowedProtocols: ['https:'] })).valid) return null;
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
  const data = Buffer.from(res.data);
  const type = detectImageType(data);
  return type ? { data, type } : null;
}

/** The picture of a banner, or null when there is none to show. Answers are kept for a while, a null too. */
export function bannerImage(app: Application, source: BannerSource): Promise<BannerImage | null> {
  const key = 'url' in source ? source.url : `${source.configId}:${source.sid}:${source.cid}:${source.path}`;
  const known = cache.get(key);
  if (known) return known.image;

  let ttl = CACHE_TTL_MS;
  const attempt = async (file: BannerFile): Promise<BannerImage | null> => {
    if ((downUntil.get(file.configId) ?? 0) > Date.now()) { ttl = RETRY_MS; return null; }
    try {
      return await load(app, file);
    } catch (err) {
      // TeamSpeak's own refusal concerns this file only (deleted, renamed); anything else the connection.
      if (!(err instanceof FtInitError || err instanceof TSApiError)) downUntil.set(file.configId, Date.now() + RETRY_MS);
      ttl = RETRY_MS;
      return null;
    }
  };
  let loading: Promise<BannerImage | null>;
  if ('url' in source) {
    // Outside the queue: a slow web host must not hold up the files of the TeamSpeak server.
    loading = loadFromWeb(source.url).catch(() => { ttl = RETRY_MS; return null; });
  } else {
    loading = (queues.get(source.configId) ?? Promise.resolve()).then(() => attempt(source));
    queues.set(source.configId, loading.then(() => sleep(SPACING_MS)));
  }

  const entry: CacheEntry = {
    bytes: 0,
    image: loading.then((image) => {
      entry.bytes = image?.data.length ?? 0;
      setTimeout(() => { if (cache.get(key) === entry) cache.delete(key); }, ttl).unref();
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
