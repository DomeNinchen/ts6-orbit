import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { buildWidgetTree, parseChannelList, parseFaq, visibleChannelIds } from '../widget/build-widget-tree.js';
import { renderWidgetSvg } from '../widget/widget-svg.js';
import { checkRepositoryPath, isBuiltinIconId, normalizeIconId, WIDGET_PUBLIC_PATH_PATTERN, type WidgetChannelNode, type WidgetData, type WidgetServerGroup } from '@ts6/common';
import { sshExecuteFor } from '../utils/ssh-query.js';
import { allocateClientFtfid, ftDownloadBytes, resolveFileTransferHost } from '../ts-client/file-transfer.js';
import { detectImageType } from './icons.routes.js';
import type { VoiceBotManager } from '../voice/voice-bot-manager.js';
import { config } from '../config.js';
import { channelBannerFile } from '../utils/channel-banner.js';
import { bannerImage, type BannerSource } from '../widget/banner-image.js';
import { countOnline, filterNeedsDetails, getOnlineCountFilter } from '../utils/online-count.js';

// Simple in-process cache (45s TTL) with bounded size
interface CacheEntry {
  data: WidgetData;
  /** Where the banner of a channel in the tree comes from (#604); never part of the answer. */
  banners: Map<number, BannerSource>;
  expiresAt: number;
}
export const widgetDataCache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 45_000;
const MAX_CACHE_SIZE = 1000;

// M7: Periodic cleanup of expired cache entries
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of widgetDataCache) {
    if (entry.expiresAt < now) widgetDataCache.delete(key);
  }
}, 60_000);

/** Fetches that are under way: requests arriving meanwhile wait for that one instead of each asking the server. */
const inFlight = new Map<string, Promise<CacheEntry | null>>();

const getWidgetData = async (token: string, req: Request) => (await getWidget(token, req))?.data ?? null;

async function getWidget(token: string, req: Request): Promise<CacheEntry | null> {
  // Asked on every request, before the cache: a fetch under way while the widget is switched off would fill it again (#582).
  const widget = await req.app.locals.prisma.widget.findUnique({ where: { token }, select: { enabled: true } });
  if (!widget?.enabled) return null;

  const cached = widgetDataCache.get(token);
  if (cached && cached.expiresAt > Date.now()) return cached;

  let pending = inFlight.get(token);
  if (!pending) {
    pending = fetchWidgetData(token, req).finally(() => inFlight.delete(token));
    inFlight.set(token, pending);
  }
  return pending;
}

async function fetchWidgetData(token: string, req: Request): Promise<CacheEntry | null> {
  const prisma = req.app.locals.prisma;
  const widget = await prisma.widget.findUnique({
    where: { token },
    include: { serverConfig: { select: { host: true } } },
  });
  if (!widget) return null;

  const pool: ConnectionPool = req.app.locals.connectionPool;
  let client;
  try {
    client = pool.getClient(widget.serverConfigId);
  } catch {
    return null; // server offline
  }

  const sid = widget.virtualServerId;
  const isPage = widget.displayMode === 'page';
  const filter = await getOnlineCountFilter(prisma, widget.serverConfigId, sid, 'widgets');
  // Without -away / -voice TS6 leaves out client_away and client_input_muted; -times (idle) only the page uses (#592).
  const clientListOptions: Record<string, string> = { '-away': '', '-voice': '' };
  if (isPage) clientListOptions['-times'] = '';
  if (filterNeedsDetails(filter) || isPage) clientListOptions['-groups'] = '';
  if (filterNeedsDetails(filter)) clientListOptions['-uid'] = '';

  const [serverInfoRaw, channelListRaw, clientListRaw, groupListRaw] = await Promise.all([
    client.execute(sid, 'serverinfo'),
    // -flags: without it TS6 leaves out channel_flag_password; the banner fields only come with -banners
    client.execute(sid, 'channellist', { '-flags': '', ...(widget.showBanners ? { '-banners': '' } : {}) }),
    client.execute(sid, 'clientlist', clientListOptions),
    isPage ? client.execute(sid, 'servergrouplist') : Promise.resolve([]),
  ]);

  const info = Array.isArray(serverInfoRaw) ? serverInfoRaw[0] : serverInfoRaw;
  const allChannels = Array.isArray(channelListRaw) ? channelListRaw : [];
  const allClients = Array.isArray(clientListRaw) ? clientListRaw : [];
  const voiceBots: VoiceBotManager = req.app.locals.voiceBotManager;

  // Hidden channels and everyone in them are dropped here, before anything is built or cached (#555).
  const shown = visibleChannelIds(allChannels, widget.channelVisibility, parseChannelList(widget.visibleChannels));
  const channels = allChannels.filter((ch: any) => shown.has(Number(ch.cid)));
  const clients = allClients.filter((c: any) => shown.has(Number(c.cid)));

  // The public page shows the icons of a client's server groups (name as tooltip); groups without one are left out.
  const iconGroups = new Map<number, WidgetServerGroup>();
  for (const g of Array.isArray(groupListRaw) ? groupListRaw : []) {
    const iconId = normalizeIconId(g.iconid);
    if (iconId > 0 && !isBuiltinIconId(iconId)) iconGroups.set(Number(g.sgid), { sgid: Number(g.sgid), name: String(g.name ?? ''), iconId });
  }

  const channelTree = widget.showChannelTree
    ? buildWidgetTree(
      channels, clients,
      isPage ? Number.MAX_SAFE_INTEGER : widget.maxChannelDepth, // the page always shows the whole tree
      widget.showClients, widget.hideEmptyChannels ?? false,
      isPage ? new Set(iconGroups.keys()) : undefined,
    )
    : [];

  const banners = widget.showBanners ? addBanners(channelTree, allChannels, widget.serverConfigId, sid) : new Map<number, BannerSource>();

  const data: WidgetData = {
    serverName: info.virtualserver_name || 'TeamSpeak Server',
    serverHost: widget.publicAddress || widget.serverConfig.host,
    serverPort: Number(info.virtualserver_port) || 9987,
    // The admin's filter for embeds (Embed widgets dialog), counted over the visible channels only.
    onlineUsers: countOnline(clients, filter, voiceBots.ownIdentityUids()),
    maxClients: Number(info.virtualserver_maxclients) || 0,
    uptime: Number(info.virtualserver_uptime) || 0,
    // M8: Redact server version/platform to prevent targeted vulnerability scanning
    platform: 'TeamSpeak',
    version: '',
    theme: widget.theme as any,
    showChannelTree: widget.showChannelTree,
    showClients: widget.showClients,
    channelTree,
    fetchedAt: new Date().toISOString(),
    displayMode: isPage ? 'page' : 'simple',
  };
  if (isPage) {
    const worn = new Set<number>();
    eachNode(channelTree, (n) => n.clients.forEach((c) => c.groups?.forEach((g) => worn.add(g))));
    data.serverGroups = [...worn].map((sgid) => iconGroups.get(sgid)!);
    // A section that is off or empty is not sent at all, so the page has no tab for it.
    if (widget.aboutEnabled && widget.about.trim()) data.about = widget.about;
    if (widget.rulesEnabled && widget.rules.trim()) data.rules = widget.rules;
    const faq = widget.faqEnabled ? parseFaq(widget.faq) : [];
    if (faq.length) data.faq = faq;
  }

  // M7: Evict oldest entry if cache is full
  if (widgetDataCache.size >= MAX_CACHE_SIZE) {
    const firstKey = widgetDataCache.keys().next().value;
    if (firstKey) widgetDataCache.delete(firstKey);
  }
  const entry: CacheEntry = { data, banners, expiresAt: Date.now() + CACHE_TTL_MS };
  widgetDataCache.set(token, entry);
  return entry;
}

function eachNode(nodes: WidgetChannelNode[], visit: (node: WidgetChannelNode) => void): void {
  for (const node of nodes) { visit(node); eachNode(node.children, visit); }
}

/**
 * Marks the channels of the tree that have a banner and returns where each one comes from (#604): an
 * https address (the client loads no http), or a file on the TeamSpeak server in any channel but one
 * with a password, released or not. Whether a visitor may see that file is checked in bannerImage.
 */
function addBanners(tree: WidgetChannelNode[], channels: any[], configId: number, sid: number): Map<number, BannerSource> {
  const banners = new Map<number, BannerSource>();
  const byId = new Map<number, any>(channels.map((ch) => [Number(ch.cid), ch]));
  eachNode(tree, (node) => {
    const url = String(byId.get(node.cid)?.channel_banner_gfx_url ?? '').trim();
    if (/^https:/i.test(url)) {
      banners.set(node.cid, { url });
    } else {
      const file = channelBannerFile(url);
      if (!file || checkRepositoryPath(file.path) || Number(byId.get(file.cid)?.channel_flag_password ?? 1) !== 0) return;
      banners.set(node.cid, { configId, sid, ...file });
    }
    // The address itself stays here; its hash gives a changed banner a new image address in the browser.
    node.banner = { key: crypto.createHash('sha256').update(url).digest('hex').slice(0, 8), mode: Number(byId.get(node.cid).channel_banner_mode) || 0 };
  });
  return banners;
}

// --- Server group icons of the public page (#555) ---
// Icon IDs are content hashes, so an icon once fetched never changes. Kept per widget token and
// icon, bounded; an icon is only served while a client on that page wears a group with it.
interface IconEntry { data: Buffer; type: string; }
const iconCache = new Map<string, IconEntry>();
const iconInFlight = new Map<string, Promise<IconEntry | null>>();
const MAX_ICON_CACHE = 500;

async function fetchIcon(token: string, iconId: number, req: Request): Promise<IconEntry | null> {
  const widget = await req.app.locals.prisma.widget.findUnique({
    where: { token },
    select: { serverConfigId: true, virtualServerId: true, serverConfig: { select: { host: true } } },
  });
  if (!widget) return null;
  // The icon pool is file storage, reachable over the SSH query only - like the icons page.
  const rows = await sshExecuteFor(req.app, widget.serverConfigId, widget.virtualServerId, 'ftinitdownload', {
    clientftfid: allocateClientFtfid(), name: `/icon_${iconId}`, cid: 0, cpw: '', seekpos: 0,
  });
  const ticket = rows[0];
  if (!ticket?.ftkey || !ticket.port) return null;
  const host = resolveFileTransferHost(ticket.ip, widget.serverConfig.host);
  const data = await ftDownloadBytes(host, Number(ticket.port), ticket.ftkey, Number(ticket.size) || 0);
  const type = detectImageType(data);
  if (!type) return null;
  if (iconCache.size >= MAX_ICON_CACHE) iconCache.delete(iconCache.keys().next().value!);
  const entry = { data, type };
  iconCache.set(`${token}:${iconId}`, entry);
  return entry;
}

export const widgetPublicRoutes: Router = Router();

/** The readable path of a public page names one widget; only an enabled widget shown as a page answers to it. */
async function tokenForPath(req: Request, path: string): Promise<string | null> {
  if (!WIDGET_PUBLIC_PATH_PATTERN.test(path)) return null;
  const widget = await req.app.locals.prisma.widget.findUnique({ where: { publicPath: path }, select: { token: true, displayMode: true, enabled: true } });
  return widget?.enabled && widget.displayMode === 'page' ? widget.token : null;
}

const byToken = (req: Request, res: Response, next: () => void) => { res.locals.widgetToken = String(req.params.token); next(); };
const byPath = async (req: Request, res: Response, next: (err?: unknown) => void) => {
  try {
    const token = await tokenForPath(req, String(req.params.path));
    if (!token) return res.status(404).json({ error: 'Page not found' });
    res.locals.widgetToken = token;
    next();
  } catch (err) { next(err); }
};

function sendImage(res: Response, image: IconEntry, maxAge: number): void {
  res.setHeader('Content-Type', image.type);
  // An uploaded SVG may carry script: opened on its own it runs nothing and loads nothing.
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  res.setHeader('Cache-Control', `public, max-age=${maxAge}`);
  res.send(image.data);
}

// GET /:token/icon/:iconId, /s/:path/icon/:iconId — a server group icon shown on the public page
const iconHandler = async (req: Request, res: Response, next: (err?: unknown) => void) => {
  try {
    const token = res.locals.widgetToken as string;
    const iconId = Number(req.params.iconId);
    const data = await getWidgetData(token, req);
    if (!data || !Number.isSafeInteger(iconId) || !data.serverGroups?.some((g) => g.iconId === iconId)) {
      return res.status(404).json({ error: 'Icon not found' });
    }
    const key = `${token}:${iconId}`;
    let icon = iconCache.get(key) ?? null;
    if (!icon) {
      let pending = iconInFlight.get(key);
      if (!pending) {
        pending = fetchIcon(token, iconId, req).catch(() => null).finally(() => iconInFlight.delete(key));
        iconInFlight.set(key, pending);
      }
      icon = await pending;
    }
    if (!icon) return res.status(404).json({ error: 'Icon not available' });
    sendImage(res, icon, 86400);
  } catch (err) { next(err); }
};
// Registered before the /:token routes: "/s/<path>/icon/..." must not be read as token "s".
widgetPublicRoutes.get('/s/:path/icon/:iconId', byPath, iconHandler);
widgetPublicRoutes.get('/:token/icon/:iconId', byToken, iconHandler);

// GET /:token/banner/:cid, /s/:path/banner/:cid — the banner of a channel shown in the widget (#604)
const bannerHandler = async (req: Request, res: Response, next: (err?: unknown) => void) => {
  try {
    const token = res.locals.widgetToken as string;
    const source = (await getWidget(token, req))?.banners.get(Number(req.params.cid));
    // Read on every request, not kept with the widget data: a release that is taken back counts at once (#637).
    const widget = source && await req.app.locals.prisma.widget.findUnique({ where: { token }, select: { enabled: true, showBanners: true, bannerChannels: true } });
    const image = source && widget?.enabled && widget.showBanners && await bannerImage(req.app, source, 'cid' in source && parseChannelList(widget.bannerChannels).includes(source.cid));
    if (!image) return res.status(404).json({ error: 'Banner not available' });
    sendImage(res, image, 300);
  } catch (err) { next(err); }
};
widgetPublicRoutes.get('/s/:path/banner/:cid', byPath, bannerHandler);
widgetPublicRoutes.get('/:token/banner/:cid', byToken, bannerHandler);

// GET /:token/data, /s/:path/data — JSON widget data
const dataHandler = async (req: Request, res: Response, next: (err?: unknown) => void) => {
  try {
    const token = res.locals.widgetToken as string;
    const data = await getWidgetData(token, req);
    if (!data) return res.status(404).json({ error: 'Widget not found or server offline' });
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=45');
    res.json(data);
  } catch (err) { next(err); }
};
widgetPublicRoutes.get('/s/:path/data', byPath, dataHandler);
widgetPublicRoutes.get('/:token/data', byToken, dataHandler);

// helmet() sends Cross-Origin-Resource-Policy: same-origin on every response, which makes browsers refuse these two
// images when another site embeds them with <img> (forum signatures, BBCode [img], external websites) - the whole point
// of the routes. The content is public anyway (/data is readable from any origin) and the token in the URL stays the
// only gate, so only these two routes are opened up; every other route keeps same-origin.
widgetPublicRoutes.get(['/:token/image.svg', '/:token/image.png'], (_req: Request, res: Response, next) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
});

// GET /:token/image.svg — SVG image
widgetPublicRoutes.get('/:token/image.svg', async (req: Request, res: Response, next) => {
  try {
    const token = req.params.token as string;
    const data = await getWidgetData(token, req);
    if (!data) return res.status(404).send('Widget not found');
    const svg = renderWidgetSvg(data);
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=45');
    res.send(svg);
  } catch (err) { next(err); }
});

// GET /:token/image.png — PNG image
widgetPublicRoutes.get('/:token/image.png', async (req: Request, res: Response, next) => {
  try {
    const token = req.params.token as string;
    const data = await getWidgetData(token, req);
    if (!data) return res.status(404).send('Widget not found');
    const svg = renderWidgetSvg(data);

    let pngBuffer: Buffer;
    try {
      const { Resvg } = await import('@resvg/resvg-js');
      const resvg = new Resvg(svg, { fitTo: { mode: 'width' as const, value: 400 } });
      pngBuffer = Buffer.from(resvg.render().asPng());
    } catch {
      // If @resvg/resvg-js is not available, fall back to SVG
      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Access-Control-Allow-Origin', '*');
      return res.send(svg);
    }

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=45');
    res.send(pngBuffer);
  } catch (err) { next(err); }
});

// --- Player Widget (Music Bot) ---

/** Generate a deterministic token for a bot ID using HMAC */
function playerWidgetToken(botId: number): string {
  return crypto.createHmac('sha256', config.jwtSecret).update(`player-widget:${botId}`).digest('hex').slice(0, 16);
}

/** Exported so admin routes can generate tokens for the UI */
export { playerWidgetToken };

// GET /player/:botId/data?token=xxx — JSON: now playing + upcoming queue
widgetPublicRoutes.get('/player/:botId/data', async (req: Request, res: Response, next) => {
  try {
    const botId = parseInt(String(req.params.botId));
    const token = req.query.token as string;
    if (!token || token !== playerWidgetToken(botId)) {
      return res.status(403).json({ error: 'Invalid token' });
    }

    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(botId);
    if (!bot) return res.status(404).json({ error: 'Bot not found' });

    const nowPlaying = bot.nowPlaying;
    const progress = bot.playbackProgress;
    const queueItems = bot.queue.getAll().slice(bot.queue.index + 1); // the current track is nowPlaying
    const upcoming = queueItems.slice(0, 5);

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=10');
    res.json({
      nowPlaying: nowPlaying ? { title: nowPlaying.title, artist: nowPlaying.artist, duration: nowPlaying.duration, source: nowPlaying.source } : null,
      progress: progress ? { position: progress.position, duration: progress.duration } : null,
      status: bot.status,
      queueLength: queueItems.length,
      upcoming: upcoming.map((q) => ({ title: q.title, artist: q.artist, duration: q.duration })),
    });
  } catch (err) { next(err); }
});

// GET /player/:botId/bbcode?token=xxx — BBCode for TS channel description
widgetPublicRoutes.get('/player/:botId/bbcode', async (req: Request, res: Response, next) => {
  try {
    const botId = parseInt(String(req.params.botId));
    const token = req.query.token as string;
    if (!token || token !== playerWidgetToken(botId)) {
      return res.status(403).json({ error: 'Invalid token' });
    }

    const manager: VoiceBotManager = req.app.locals.voiceBotManager;
    const bot = manager.getBot(botId);
    if (!bot) return res.status(404).send('Bot not found');

    const nowPlaying = bot.nowPlaying;
    const progress = bot.playbackProgress;
    const queueItems = bot.queue.getAll().slice(bot.queue.index + 1); // the current track is nowPlaying
    const upcoming = queueItems.slice(0, 5);

    let bb = '[b]🎵 Now Playing[/b]\n';
    if (nowPlaying) {
      const artist = nowPlaying.artist ? ` — ${nowPlaying.artist}` : '';
      bb += `[color=#00aaff]${nowPlaying.title}${artist}[/color]\n`;
      if (progress) {
        const pos = formatTime(progress.position);
        const dur = formatTime(progress.duration);
        bb += `${pos} / ${dur}\n`;
      }
    } else {
      bb += '[i]Nothing playing[/i]\n';
    }

    if (upcoming.length > 0) {
      bb += '\n[b]Up Next[/b]\n';
      upcoming.forEach((item, i) => {
        const artist = item.artist ? ` — ${item.artist}` : '';
        bb += `${i + 1}. ${item.title}${artist}\n`;
      });
      if (queueItems.length > 5) {
        bb += `[i]... and ${queueItems.length - 5} more[/i]\n`;
      }
    }

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=10');
    res.send(bb);
  } catch (err) { next(err); }
});

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}
