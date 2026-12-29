import path from 'path';
import type { PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../middleware/error-handler.js';
import { commaListsIntersect } from '../utils/group-match.js';
import { MUSIC_DIR } from './audio/media-dirs.js';
import { downloadYouTube, infoFacts, liveOrDownloadedItem, lookUpTrack } from './audio/youtube.js';
import { type Blocklist, loadBlocklist, NO_BLOCKLIST } from './music-blocklist.js';
import { saveMusicRequest } from './music-request-history.js';
import type { QueueItem, Requester } from './playlist/queue.js';
import { RequestLimiter } from './request-limits.js';
import { isYtDlpStreamHost } from './streaming/video-download.js';
import { botNotConnected, type VoiceBot } from './voice-bot.js';

// Music requests by TeamSpeak clients (#704), from chat and from the portal: blocklist, limits and exempt
// groups in one place, in front of the queue.

export const requestLimiter = new RequestLimiter();

/** A TeamSpeak client asking for something; `groups` is only called when the bot has exempt groups. */
export interface TsRequester extends Requester {
  groups: () => Promise<string | null>;
}

interface RequestRules {
  blocklist: Blocklist;
  /** 0 = no limit */
  count: number;
  minutes: number;
  queueMax: number;
}

/** What applies to this client on this bot. Groups that cannot be read exempt nobody. */
export async function rulesFor(prisma: PrismaClient, bot: VoiceBot, who: TsRequester): Promise<RequestRules> {
  const row = await prisma.musicBot.findUnique({
    where: { id: bot.id },
    select: { requestLimitCount: true, requestLimitMinutes: true, requestQueueMax: true, requestExemptGroups: true },
  });
  if (row?.requestExemptGroups) {
    const groups = await who.groups().catch((err: any) => {
      console.error(`[MusicRequests] Bot ${bot.id}: could not read the server groups of ${who.name}: ${err.message}`);
      return null;
    });
    if (groups && commaListsIntersect(groups, row.requestExemptGroups)) return { blocklist: NO_BLOCKLIST, count: 0, minutes: 0, queueMax: 0 };
  }
  return {
    blocklist: await loadBlocklist(prisma, bot.currentConfig.serverConfigId),
    count: row?.requestLimitCount ?? 0,
    minutes: row?.requestLimitMinutes ?? 0,
    queueMax: row?.requestQueueMax ?? 0,
  };
}

const isBusy = (bot: VoiceBot) => bot.status === 'playing' || bot.status === 'paused';

/** The playing title does not count, and neither does one that starts right away. */
function requireQueueRoom(bot: VoiceBot, key: string, max: number): void {
  if (!max || !isBusy(bot)) return;
  const waiting = bot.queue.getAll().slice(bot.queue.index + 1).filter((i) => i.requestedBy?.key === key).length;
  if (waiting >= max) throw new AppError(429, `You already have ${waiting} title(s) waiting in the queue; this bot allows at most ${max} per person.`, String(max), 'QUEUE_LIMIT');
}

export interface PlacedRequest {
  item: QueueItem;
  queued: boolean;
  /** Its number in !queue, where the playing title is number 1 */
  position: number;
}

/** Checks a request, loads its title and plays it - or queues it when something is playing. */
export async function placeRequest(prisma: PrismaClient, bot: VoiceBot, who: TsRequester, load: (blocklist: Blocklist) => Promise<QueueItem>): Promise<PlacedRequest> {
  if (bot.status !== 'connected' && !isBusy(bot)) throw botNotConnected();
  const rules = await rulesFor(prisma, bot, who);
  const takeBack = rules.count ? requestLimiter.take(`${bot.id}/${who.key}`, rules.count, rules.minutes) : () => {};
  try {
    requireQueueRoom(bot, who.key, rules.queueMax);
    const item: QueueItem = { ...await load(rules.blocklist), requestedBy: { key: who.key, name: who.name } };
    // Again, now that it is loaded: other requests of the same client may have arrived first
    requireQueueRoom(bot, who.key, rules.queueMax);
    if (isBusy(bot)) {
      bot.queue.add(item);
      return { item, queued: true, position: bot.queue.getAll().indexOf(item) + 1 };
    }
    // insertNext(), not add() and playing the last one - that would strand anything already queued
    bot.queue.insertNext(item);
    await bot.playItem(item);
    return { item, queued: false, position: 1 };
  } catch (err) {
    takeBack();
    throw err;
  }
}

/** Loads a link or a yt-dlp search, and remembers it in the request history. */
export const fromLink = (prisma: PrismaClient, bot: VoiceBot, source: string) => async (blocklist: Blocklist): Promise<QueueItem> => {
  const { filePath, info } = await downloadYouTube(source, MUSIC_DIR, { allowLive: true, blocklist });
  const item = liveOrDownloadedItem(filePath, info);
  if (item.sourceUrl) {
    saveMusicRequest(prisma, bot.currentConfig.serverConfigId, item.sourceUrl, item.title, item.source === 'live')
      .catch((err) => console.error('[MusicRequests] Failed to save music request history:', err.message));
  }
  return item;
};

/** The title behind a link or a yt-dlp search, to save it as a favorite: nothing is downloaded or played. */
export async function lookUpItem(blocklist: Blocklist, source: string): Promise<QueueItem> {
  blocklist.check({ urls: [source] });
  const { info } = await lookUpTrack(source);
  blocklist.check(infoFacts(info));
  return liveOrDownloadedItem('', info);
}

/**
 * Refuses a blocked source of a video stream and returns the one to play: a search becomes the video that was
 * checked, so a second search cannot find another one. Asks yt-dlp only when the connection has a blocklist.
 */
export async function allowedVideoSource(blocklist: Blocklist, source: string): Promise<string> {
  if (!blocklist.active) return source;
  const isSearch = source.startsWith('ytsearch');
  if (!isSearch && !isYtDlpStreamHost(source)) {
    // A file or a direct stream: the name is all there is.
    // shortcut: a redirect to a blocked site is not seen here, resolve it first if that is ever used to get around the list
    let name = path.basename(source.split(/[?#]/)[0]);
    try { name = decodeURIComponent(name); } catch { /* as it is */ }
    blocklist.check({ texts: [name.replace(/[_.]+/g, ' ')], urls: [source] });
    return source;
  }
  if (!isSearch) blocklist.check({ urls: [source] });
  const { info } = await lookUpTrack(source);
  blocklist.check(infoFacts(info));
  return isSearch ? info.url : source;
}
