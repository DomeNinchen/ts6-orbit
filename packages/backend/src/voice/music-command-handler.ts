import type { PrismaClient } from '../generated/prisma/client.js';
import { VoiceBotManager } from './voice-bot-manager.js';
import type { VoiceBot } from './voice-bot.js';
import type { QueueItem } from './playlist/queue.js';
import { fromFavorite, listFavorites, saveFavorite } from './music-favorites.js';
import { allowedVideoSource, fromLink, lookUpItem, placeRequest, rulesFor, type PlacedRequest, type TsRequester } from './music-requests.js';
import { stationFacts } from './music-blocklist.js';
import { STREAM_PRESETS } from './streaming/types.js';
import { getStreamDefaults } from '../utils/stream-defaults.js';
import { canRunCommand } from '../utils/command-permissions.js';
import { tallyVotes, type VoteSkipRule } from './vote-skip.js';

/** Favorites per !favs page; long titles are cut, so a page stays within one chat message. */
const FAVORITES_PAGE = 10;
const FAVORITE_TITLE_MAX = 80;

/** Radio stations and live streams are never voted away; only tracks are. */
function isStreamEntry(item: QueueItem): boolean {
  return item.source === 'radio' || item.source === 'live' || !!item.streamUrl;
}
const NO_VOTE_ON_STREAMS = 'Vote skip is not available for radio stations and live streams.';

/** The vote on one queue entry: who voted, whether an admin vetoed it, and the rule it was last counted with (for the web player). */
interface SkipVote {
  item: QueueItem;
  voters: Set<number>;
  vetoed: boolean;
  rule: VoteSkipRule | null;
}
const CMD_PREFIX = '!';

const MUSIC_COMMANDS = new Set([
  'radio', 'play', 'stop', 'pause', 'skip', 'next', 'prev',
  'vol', 'volume', 'np', 'nowplaying', 'queue', 'add',
  'stream', 'stopstream', 'viewers', 'streamqueue', 'streamskip', 'voteskip', 'veto',
  'fav', 'favs', 'playfav',
  // 'streamnow' is implemented below but deliberately left out: !stream's new
  // queueing behaviour should settle in practice before a second way to
  // switch the source lands in chat. Adding it to this set enables it; the
  // web interface already offers the same thing.
]);

// Aliases that dispatch to the same handler in the switch below share one
// permission entry, keyed by the first (canonical) name in each `case`
// group - otherwise restricting "!skip" would do nothing against "!next"
// typed instead (DomeNinchen/ts6-orbit#184). Must stay in sync with the
// RESTRICTABLE_COMMANDS list in @ts6/common, which lists canonical names only.
const COMMAND_ALIASES: Record<string, string> = {
  next: 'skip',
  volume: 'vol',
  nowplaying: 'np',
  add: 'queue',
  favs: 'fav',
  playfav: 'play',
};

// Spotify doesn't allow playback through its API for third-party apps like
// this one, so a track link is instead resolved to "<artist> <title>" and
// searched on YouTube the same way a plain-text query would be - see
// clusterzx/ts6-manager#44. Only track links (not playlists/albums).
const SPOTIFY_TRACK_URL = /^https?:\/\/open\.spotify\.com\/(?:intl-\w+\/)?track\/[A-Za-z0-9]+/;

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

/** Resolves a Spotify track URL to "<artist> <title>" via its public page's OpenGraph tags. No API key needed, but also no official support - best-effort. */
async function resolveSpotifyTrack(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) return null;
    const html = await res.text();
    const titleMatch = html.match(/<meta property="og:title" content="([^"]*)"/);
    if (!titleMatch) return null;
    const title = decodeHtmlEntities(titleMatch[1]);
    // og:description is "<artist> · <album> · Song · <year>"
    const descMatch = html.match(/<meta property="og:description" content="([^"]*)"/);
    const artist = descMatch ? decodeHtmlEntities(descMatch[1].split(' · ')[0]).trim() : null;
    return artist ? `${artist} ${title}` : title;
  } catch {
    return null;
  }
}

/**
 * A bare URL is used as-is (after resolving a Spotify track link to a search
 * query first); anything else is treated as a search query via yt-dlp's own
 * "ytsearch1:" syntax, which resolves to the first result the same way a
 * real URL would - no separate search API/UI needed.
 */
async function toYtDlpSource(input: string): Promise<string> {
  if (SPOTIFY_TRACK_URL.test(input)) {
    const query = await resolveSpotifyTrack(input);
    if (!query) throw new Error('Could not resolve that Spotify link');
    return `ytsearch1:${query}`;
  }
  return input.startsWith('http://') || input.startsWith('https://') ? input : `ytsearch1:${input}`;
}

/**
 * Handles text-based music commands (!radio, !play, !stop, etc.)
 * by listening directly on each VoiceBot's TS3 connection.
 *
 * The bot receives `notifytextmessage` in its own channel —
 * no SSH EventBridge needed.
 */
export class MusicCommandHandler {
  private registeredBots = new Set<number>();
  /** !voteskip voters (client IDs) per bot, for the queue entry they voted on; another entry playing = no votes. */
  private skipVotes = new Map<number, SkipVote>();
  /** The queue entry each bot last posted the !voteskip hint for (a live retry restarts the same entry). */
  private hinted = new Map<number, QueueItem>();

  constructor(
    private prisma: PrismaClient,
    private voiceBotManager: VoiceBotManager,
  ) {}

  /**
   * Register text message listener on a VoiceBot instance.
   * Called by VoiceBotManager whenever a bot is created/started.
   */
  registerBot(botId: number, bot: VoiceBot): void {
    if (this.registeredBots.has(botId)) return;
    this.registeredBots.add(botId);

    bot.on('textMessage', (data: Record<string, string>) => {
      this.onTextMessage(botId, bot, data).catch(err => {
        console.error(`[MusicCmd] Error processing text message on bot ${botId}: ${err.message}`);
      });
    });

    bot.on('command', (cmd: { name: string }) => {
      if (/^notifyclient(enterview|leftview|moved)$/.test(cmd.name)) {
        this.recountSkipVotes(botId, bot).catch((err) => {
          console.error(`[MusicCmd] Recounting skip votes on bot ${botId} failed: ${err.message}`);
        });
      }
    });

    bot.on('started', (item: QueueItem) => {
      this.postVoteSkipHint(botId, bot, item).catch((err) => {
        console.error(`[MusicCmd] Vote skip hint on bot ${botId} failed: ${err.message}`);
      });
    });

    console.log(`[MusicCmd] Registered text command listener on bot ${botId}`);
  }

  unregisterBot(botId: number): void {
    this.registeredBots.delete(botId);
    this.skipVotes.delete(botId);
    this.hinted.delete(botId);
  }

  /** The running vote for the web player: null when there is none for the track playing now. */
  voteSkipStatus(botId: number, bot: VoiceBot): { votes: number; needed: number; vetoed: boolean } | null {
    const entry = this.skipVotes.get(botId);
    const people = bot.channelPeopleIds;
    if (!entry || entry.item !== bot.nowPlaying) return null;
    if (entry.vetoed) return { votes: 0, needed: 0, vetoed: true };
    if (!entry.rule || !people) return null;
    const t = tallyVotes(people, entry.voters, entry.rule);
    return t.votes > 0 ? { votes: t.votes, needed: t.needed, vetoed: false } : null;
  }

  private async onTextMessage(botId: number, bot: VoiceBot, data: Record<string, string>): Promise<void> {
    const msg = (data.msg || '').trim();
    if (!msg.startsWith(CMD_PREFIX)) return;

    const parts = msg.substring(CMD_PREFIX.length).split(/\s+/);
    const command = parts[0].toLowerCase();
    if (!MUSIC_COMMANDS.has(command)) return;

    const rawArgs = parts.slice(1).join(' ').trim();
    // TS3 auto-wraps links in chat as BBCode: [URL]https://...[/URL]. Every
    // command here that expects a bare URL (!play, !queue, !stream) reads
    // straight from `args`, so strip the wrapper once instead of at each
    // call site.
    const args = rawArgs.replace(/\[URL\](.*?)\[\/URL\]/gi, '$1');
    const userClid = Number.parseInt(data.invokerid || '0');
    if (!userClid) return;

    // Ignore messages from ourselves (the bot)
    if (userClid === bot.ts3ClientId) return;

    const serverConfigId = bot.currentConfig.serverConfigId;
    const permissionCommand = COMMAND_ALIASES[command] ?? command;
    // Asked for at most once per command, by the permission check or by the exempt groups
    let lookup: Promise<string | null> | null = null;
    const groups = () => (lookup ??= bot.getClientServerGroups(userClid, data.invokeruid).catch((err: any) => {
      console.error(`[MusicCmd] Failed to look up server groups for clid=${userClid}: ${err.message}`);
      return null;
    }));
    const allowed = await canRunCommand(this.prisma, serverConfigId, permissionCommand, groups);
    if (!allowed) {
      await this.denyCommand(bot, userClid, serverConfigId, permissionCommand);
      return;
    }

    console.log(`[MusicCmd] Bot ${botId}: !${command} ${args} (from clid=${userClid})`);
    // uid is unique; the clid is only a fallback should the server ever leave it out
    const requester: TsRequester = { key: `ts:${data.invokeruid || `clid${userClid}`}`, name: data.invokername || `clid ${userClid}`, groups };

    try {
      switch (command) {
        case 'radio':
          await this.handleRadio(botId, bot, userClid, args, requester);
          break;
        case 'play':
          await this.handlePlay(bot, userClid, args, requester);
          break;
        case 'stop':
          this.handleStop(bot, userClid);
          break;
        case 'pause':
          this.handlePause(bot, userClid);
          break;
        case 'skip':
        case 'next':
          await this.handleSkip(bot, userClid);
          break;
        case 'voteskip':
          await this.handleVoteSkip(botId, bot, userClid);
          break;
        case 'veto':
          this.handleVeto(botId, bot, userClid);
          break;
        case 'prev':
          await this.handlePrev(bot, userClid);
          break;
        case 'vol':
        case 'volume':
          this.handleVolume(bot, userClid, args);
          break;
        case 'np':
        case 'nowplaying':
          this.handleNowPlaying(bot, userClid);
          break;
        case 'queue':
        case 'add':
          await this.handleQueue(bot, userClid, args, requester);
          break;
        case 'fav':
          await this.handleFav(bot, userClid, args, data.invokeruid, requester);
          break;
        case 'favs':
          await this.handleFavs(bot, userClid, args, data.invokeruid);
          break;
        case 'playfav':
          await this.handlePlayFav(bot, userClid, args, data.invokeruid, requester);
          break;
        case 'stream':
          await this.handleStream(bot, userClid, args, requester);
          break;
        case 'streamnow':
          await this.handleStreamNow(bot, userClid, args, requester);
          break;
        case 'streamqueue':
          this.handleStreamQueue(bot, userClid);
          break;
        case 'streamskip':
          await this.handleStreamSkip(bot, userClid);
          break;
        case 'stopstream':
          await this.handleStopStream(bot, userClid);
          break;
        case 'viewers':
          this.handleViewers(bot, userClid);
          break;
      }
    } catch (err: any) {
      console.error(`[MusicCmd] Error handling !${command}: ${err.message}`);
      this.reply(bot, userClid, `Error: ${err.message}`);
    }
  }

  private reply(bot: VoiceBot, targetClid: number, msg: string): void {
    try {
      bot.sendTextMessage(targetClid, msg);
    } catch (err: any) {
      console.error(`[MusicCmd] Failed to send reply: ${err.message}`);
    }
  }

  /** Tells the user a command was blocked, naming the required group(s) by name where possible (DomeNinchen/ts6-orbit#184). */
  private async denyCommand(bot: VoiceBot, userClid: number, serverConfigId: number, command: string): Promise<void> {
    const perm = await this.prisma.botCommandPermission.findUnique({
      where: { serverConfigId_command: { serverConfigId, command } },
    });
    const groupIds = (perm?.allowedGroupIds || '').split(',').map((s) => s.trim()).filter(Boolean);

    // Restricted by default (no row) with no group ever assigned - a
    // "required role" would be misleading since none exists yet.
    if (groupIds.length === 0) {
      this.reply(bot, userClid, 'You do not have permission to execute this command.\nThis command has not been enabled for any group yet.');
      return;
    }

    let roleLabel = 'a different role';
    try {
      const names = await bot.getServerGroupNames();
      if (names) roleLabel = groupIds.map((id) => names[id] || `#${id}`).join(' or ');
    } catch (err: any) {
      console.error(`[MusicCmd] Failed to resolve group names for denial message: ${err.message}`);
    }
    this.reply(bot, userClid, `You do not have permission to execute this command.\nRequired role: ${roleLabel}`);
  }

  // ─── Command Handlers ───────────────────────────────────────

  private async handleRadio(botId: number, bot: VoiceBot, userClid: number, args: string, requester: TsRequester): Promise<void> {
    // Get serverConfigId for this bot from DB
    const dbBot = await this.prisma.musicBot.findUnique({ where: { id: botId }, select: { serverConfigId: true } });
    if (!dbBot) {
      this.reply(bot, userClid, 'Bot config not found.');
      return;
    }

    const stations = await this.prisma.radioStation.findMany({
      where: { serverConfigId: dbBot.serverConfigId },
      orderBy: { name: 'asc' },
    });

    if (stations.length === 0) {
      this.reply(bot, userClid, 'No radio stations configured.');
      return;
    }

    // No argument — list stations
    if (!args) {
      const lines = stations.map((s: any) => `[${s.id}] ${s.name}${s.genre ? ` (${s.genre})` : ''}`);
      this.reply(bot, userClid, 'Radio Stations:\n' + lines.join('\n'));
      return;
    }

    // Argument — play station by ID
    const stationId = Number.parseInt(args);
    if (Number.isNaN(stationId)) {
      this.reply(bot, userClid, 'Usage: !radio <id> — Use !radio to list stations.');
      return;
    }

    const station = stations.find((s: any) => s.id === stationId);
    if (!station) {
      this.reply(bot, userClid, `Station #${stationId} not found. Use !radio to list stations.`);
      return;
    }

    (await rulesFor(this.prisma, bot, requester)).blocklist.check(stationFacts(station));
    const queueItem: QueueItem = {
      id: `radio_${station.id}`,
      title: station.name,
      artist: station.genre ?? 'Radio',
      filePath: '',
      source: 'radio',
      streamUrl: station.url,
    };

    await bot.playStream(queueItem);
    this.reply(bot, userClid, `Now playing: ${station.name}`);
  }

  private async handlePlay(bot: VoiceBot, userClid: number, args: string, requester: TsRequester): Promise<void> {
    if (!args) {
      if (bot.status === 'paused') {
        bot.resume();
        this.reply(bot, userClid, 'Resumed.');
        return;
      }
      this.reply(bot, userClid, 'Usage: !play <youtube-url or search terms>');
      return;
    }

    this.reply(bot, userClid, 'Loading...');

    try {
      this.confirmRequest(bot, userClid, await placeRequest(this.prisma, bot, requester, fromLink(this.prisma, bot, await toYtDlpSource(args))));
    } catch (err: any) {
      this.reply(bot, userClid, `Failed to play: ${err.message}`);
    }
  }

  private confirmRequest(bot: VoiceBot, userClid: number, { item, queued, position }: PlacedRequest): void {
    const title = item.artist ? `${item.artist} - ${item.title}` : item.title;
    this.reply(bot, userClid, queued ? `Queued: ${title} (position #${position})` : `Now playing: ${title}`);
  }

  // ─── Favorites (#704) ───────────────────────────────────────

  /** !fav saves the playing title, !fav <link or search terms> that one */
  private async handleFav(bot: VoiceBot, userClid: number, args: string, uid: string, requester: TsRequester): Promise<void> {
    if (!uid) throw new Error('TeamSpeak did not send your unique ID, so there is no list to use.');
    let item: QueueItem | undefined;
    if (args) {
      this.reply(bot, userClid, 'Loading...');
      const { blocklist } = await rulesFor(this.prisma, bot, requester);
      item = await lookUpItem(blocklist, await toYtDlpSource(args));
    }
    const { title, number, added } = await saveFavorite(this.prisma, bot, uid, item);
    this.reply(bot, userClid, added ? `Saved as favorite #${number}: ${title}` : `Already your favorite #${number}: ${title}`);
  }

  private async handleFavs(bot: VoiceBot, userClid: number, args: string, uid: string): Promise<void> {
    if (!uid) throw new Error('TeamSpeak did not send your unique ID, so there is no list to use.');
    const favorites = await listFavorites(this.prisma, bot.currentConfig.serverConfigId, uid);
    if (favorites.length === 0) {
      this.reply(bot, userClid, 'You have no favorites yet. !fav saves the title that is playing, !fav <link> another one.');
      return;
    }
    const pages = Math.ceil(favorites.length / FAVORITES_PAGE);
    const page = Math.min(Math.max(Number.parseInt(args) || 1, 1), pages);
    const start = (page - 1) * FAVORITES_PAGE;
    const lines = favorites.slice(start, start + FAVORITES_PAGE).map((f, i) => {
      const title = [...(f.artist ? `${f.artist} - ${f.title}` : f.title)];
      return `${start + i + 1}. ${title.length > FAVORITE_TITLE_MAX ? `${title.slice(0, FAVORITE_TITLE_MAX - 1).join('')}…` : title.join('')}`;
    });
    if (pages > 1) lines.push(`Page ${page} of ${pages}, !favs <page> shows another one`);
    this.reply(bot, userClid, `Your favorites (${favorites.length}), !playfav <number> plays one:\n${lines.join('\n')}`);
  }

  private async handlePlayFav(bot: VoiceBot, userClid: number, args: string, uid: string, requester: TsRequester): Promise<void> {
    if (!uid) throw new Error('TeamSpeak did not send your unique ID, so there is no list to use.');
    if (!/^\d+$/.test(args)) {
      this.reply(bot, userClid, 'Usage: !playfav <number>  — !favs lists your favorites with their numbers.');
      return;
    }
    const favorites = await listFavorites(this.prisma, bot.currentConfig.serverConfigId, uid);
    const favorite = favorites[Number(args) - 1];
    if (!favorite) {
      this.reply(bot, userClid, favorites.length ? `There is no favorite #${args}, you have ${favorites.length}.` : 'You have no favorites yet. !fav saves the title that is playing, !fav <link> another one.');
      return;
    }
    this.reply(bot, userClid, 'Loading...');
    try {
      this.confirmRequest(bot, userClid, await placeRequest(this.prisma, bot, requester, fromFavorite(this.prisma, bot, favorite)));
    } catch (err: any) {
      this.reply(bot, userClid, `Failed to play: ${err.message}`);
    }
  }

  private showQueue(bot: VoiceBot, userClid: number): void {
    const items = bot.queue.getAll();
    if (items.length === 0) {
      this.reply(bot, userClid, 'Queue is empty.');
      return;
    }

    const currentIdx = bot.queue.index;
    const lines = items.slice(0, 15).map((item, i) => {
      const marker = i === currentIdx ? '▶ ' : '  ';
      const artist = item.artist ? `${item.artist} - ` : '';
      const dur = item.duration ? ` [${Math.floor(item.duration / 60)}:${String(Math.floor(item.duration % 60)).padStart(2, '0')}]` : '';
      const from = item.requestedBy ? ` (${item.requestedBy.name})` : '';
      return `${marker}${i + 1}. ${artist}${item.title}${dur}${from}`;
    });
    if (items.length > 15) lines.push(`  ... and ${items.length - 15} more`);
    this.reply(bot, userClid, `Queue (${items.length} tracks${bot.queue.fair ? ', fair order' : ''}):\n${lines.join('\n')}`);
  }

  private async handleQueue(bot: VoiceBot, userClid: number, args: string, requester: TsRequester): Promise<void> {
    // No args or "show" — display current queue
    if (!args || args.toLowerCase() === 'show') {
      this.showQueue(bot, userClid);
      return;
    }

    // !queue remove <index>
    if (args.toLowerCase().startsWith('remove ')) {
      const idx = Number.parseInt(args.substring(7).trim()) - 1; // 1-based to 0-based
      const removed = Number.isNaN(idx) ? null : bot.queue.removeAt(idx);
      if (!removed) {
        this.reply(bot, userClid, `Invalid index. Queue has ${bot.queue.length} tracks.`);
        return;
      }
      this.reply(bot, userClid, `Removed #${idx + 1}: ${removed.title}`);
      return;
    }

    // !queue play <index>
    if (args.toLowerCase().startsWith('play ')) {
      const idx = Number.parseInt(args.substring(5).trim()) - 1; // 1-based to 0-based
      const item = bot.queue.playNow(idx);
      if (!item) {
        this.reply(bot, userClid, `Invalid index. Queue has ${bot.queue.length} tracks.`);
        return;
      }
      if (item.streamUrl) {
        await bot.playStream(item);
      } else {
        await bot.play(item);
      }
      this.reply(bot, userClid, `Playing #${idx + 1}: ${item.title}`);
      return;
    }

    // !queue clear
    if (args.toLowerCase() === 'clear') {
      bot.queue.clear();
      this.reply(bot, userClid, 'Queue cleared.');
      return;
    }

    // URL or search terms provided — add to queue without interrupting
    this.reply(bot, userClid, 'Loading...');

    try {
      this.confirmRequest(bot, userClid, await placeRequest(this.prisma, bot, requester, fromLink(this.prisma, bot, await toYtDlpSource(args))));
    } catch (err: any) {
      this.reply(bot, userClid, `Failed to queue: ${err.message}`);
    }
  }

  private handleStop(bot: VoiceBot, userClid: number): void {
    // Avoids the misleading "Playback stopped." when nothing was actually
    // playing - e.g. only a video stream was active (stopped separately
    // via !stopstream, which this command intentionally doesn't touch).
    const idle = bot.status !== 'playing' && bot.status !== 'paused';
    bot.stopAudio(); // also when idle: the bot may be about to go on after a title it could not play
    this.reply(bot, userClid, idle ? 'Nothing was playing.' : 'Playback stopped.');
  }

  private handlePause(bot: VoiceBot, userClid: number): void {
    if (bot.status === 'paused') {
      bot.resume();
      this.reply(bot, userClid, 'Resumed.');
    } else if (bot.status === 'playing') {
      bot.pause();
      this.reply(bot, userClid, 'Paused.');
    } else {
      this.reply(bot, userClid, 'Nothing is playing.');
    }
  }

  private async handleSkip(bot: VoiceBot, userClid: number): Promise<void> {
    this.reply(bot, userClid, await this.skipTrack(bot));
  }

  /** The one way chat commands skip a track (!skip and a passed !voteskip); returns what to tell the user. */
  private async skipTrack(bot: VoiceBot): Promise<string> {
    const next = bot.queue.next();
    if (next) {
      if (next.streamUrl) {
        await bot.playStream(next);
      } else {
        await bot.play(next);
      }
      return `Skipped to: ${next.title}`;
    }
    bot.stopAudio();
    return 'Queue empty — playback stopped.';
  }

  private say(bot: VoiceBot, msg: string): void {
    try {
      bot.sendChannelMessage(msg);
    } catch (err: any) {
      console.error(`[MusicCmd] Failed to send channel message: ${err.message}`);
    }
  }

  /** The bot's vote-skip rule, read fresh so a changed setting applies at once; null = switched off. */
  private async voteSkipRule(botId: number): Promise<VoteSkipRule | null> {
    const row = await this.prisma.musicBot.findUnique({
      where: { id: botId },
      select: { voteSkipEnabled: true, voteSkipPercent: true, voteSkipMinVotes: true },
    });
    return row?.voteSkipEnabled ? { percent: row.voteSkipPercent, minVotes: row.voteSkipMinVotes } : null;
  }

  /** One short line per new track, only when the bot has vote skip and its hint switched on. */
  private async postVoteSkipHint(botId: number, bot: VoiceBot, item: QueueItem): Promise<void> {
    if (!item || isStreamEntry(item) || this.hinted.get(botId) === item) return;
    this.hinted.set(botId, item);
    const row = await this.prisma.musicBot.findUnique({ where: { id: botId }, select: { voteSkipEnabled: true, voteSkipHint: true } });
    if (row?.voteSkipEnabled && row.voteSkipHint) this.say(bot, `Now playing: ${item.title}. Type !voteskip to vote to skip it.`);
  }

  /** !veto: the vote on this track ends and no new one starts until the next track. */
  private handleVeto(botId: number, bot: VoiceBot, userClid: number): void {
    const item = bot.nowPlaying;
    if (!item) {
      this.reply(bot, userClid, 'Nothing is playing.');
      return;
    }
    if (isStreamEntry(item)) {
      this.reply(bot, userClid, NO_VOTE_ON_STREAMS);
      return;
    }
    const entry = this.skipVotes.get(botId);
    const dropped = entry?.item === item ? entry.voters.size : 0;
    if (entry?.item === item && entry.vetoed) {
      this.reply(bot, userClid, 'Vote skip is already vetoed for this track.');
      return;
    }
    this.skipVotes.set(botId, { item, voters: new Set(), vetoed: true, rule: entry?.rule ?? null });
    this.say(bot, `Skip vote vetoed${dropped ? ` (${dropped} vote${dropped === 1 ? '' : 's'} dropped)` : ''}, ${item.title} keeps playing.`);
  }

  private async handleVoteSkip(botId: number, bot: VoiceBot, userClid: number): Promise<void> {
    const rule = await this.voteSkipRule(botId);
    if (!rule) {
      this.reply(bot, userClid, 'Vote skip is switched off for this bot.');
      return;
    }
    const item = bot.nowPlaying;
    if (!item) {
      this.reply(bot, userClid, 'Nothing is playing.');
      return;
    }
    if (isStreamEntry(item)) {
      this.reply(bot, userClid, NO_VOTE_ON_STREAMS);
      return;
    }
    const people = bot.channelPeopleIds;
    if (!people?.has(userClid)) {
      this.reply(bot, userClid, 'Only listeners in my channel can vote.');
      return;
    }
    let entry = this.skipVotes.get(botId);
    if (entry?.item !== item) this.skipVotes.set(botId, (entry = { item, voters: new Set(), vetoed: false, rule }));
    entry.rule = rule;
    if (entry.vetoed) {
      this.reply(bot, userClid, 'Vote skip was vetoed for this track.');
      return;
    }
    if (entry.voters.has(userClid)) {
      const t = tallyVotes(people, entry.voters, rule);
      // Passed without a new vote = the setting was lowered meanwhile
      if (!t.passed) {
        this.reply(bot, userClid, `You already voted. Skip: ${t.votes}/${t.needed} votes`);
        return;
      }
    }
    entry.voters.add(userClid);
    await this.announceSkipVotes(botId, bot, people, entry, rule);
  }

  /** Somebody came, left or moved: votes of people no longer here lapse, and fewer people can complete the quorum. */
  private async recountSkipVotes(botId: number, bot: VoiceBot): Promise<void> {
    const entry = this.skipVotes.get(botId);
    if (!entry) return;
    const people = bot.channelPeopleIds;
    if (bot.nowPlaying !== entry.item || !people) {
      this.skipVotes.delete(botId);
      return;
    }
    if (entry.vetoed) return; // kept until the track changes, so new votes stay refused
    let lapsed = false;
    for (const clid of entry.voters) if (!people.has(clid)) { entry.voters.delete(clid); lapsed = true; }
    if (entry.voters.size === 0) {
      this.skipVotes.delete(botId);
      if (lapsed) this.say(bot, 'Skip vote ended, nobody who voted is left.');
      return;
    }
    const rule = await this.voteSkipRule(botId);
    if (!rule || this.skipVotes.get(botId) !== entry) return;
    entry.rule = rule;
    // A newcomer only raises the bar - no message for that, the next vote shows it
    if (lapsed || tallyVotes(people, entry.voters, rule).passed) await this.announceSkipVotes(botId, bot, people, entry, rule);
  }

  private async announceSkipVotes(
    botId: number, bot: VoiceBot, people: ReadonlySet<number>,
    entry: SkipVote, rule: VoteSkipRule,
  ): Promise<void> {
    const t = tallyVotes(people, entry.voters, rule);
    if (!t.passed) {
      this.say(bot, `Skip: ${t.votes}/${t.needed} votes (!voteskip)`);
      return;
    }
    // Synchronously before the await, so a second vote arriving meanwhile cannot skip twice
    if (this.skipVotes.get(botId) !== entry) return;
    this.skipVotes.delete(botId);
    const result = await this.skipTrack(bot);
    this.say(bot, `Vote skip passed (${t.votes}/${t.needed}), skipped ${entry.item.title}. ${result}`);
  }

  private async handlePrev(bot: VoiceBot, userClid: number): Promise<void> {
    const prev = bot.queue.previous();
    if (prev) {
      if (prev.streamUrl) {
        await bot.playStream(prev);
      } else {
        await bot.play(prev);
      }
      this.reply(bot, userClid, `Previous: ${prev.title}`);
    } else {
      this.reply(bot, userClid, 'No previous track.');
    }
  }

  private handleVolume(bot: VoiceBot, userClid: number, args: string): void {
    if (!args) {
      const vol = bot.currentConfig.volume;
      this.reply(bot, userClid, `Volume: ${vol}%`);
      return;
    }

    const vol = Number.parseInt(args);
    if (Number.isNaN(vol) || vol < 0 || vol > 100) {
      this.reply(bot, userClid, 'Usage: !vol <0-100>');
      return;
    }

    bot.setVolume(vol);
    this.reply(bot, userClid, `Volume set to ${vol}%.`);
  }

  private handleNowPlaying(bot: VoiceBot, userClid: number): void {
    const np = bot.nowPlaying;
    if (!np) {
      this.reply(bot, userClid, 'Nothing is playing.');
      return;
    }

    const artist = np.artist ? `${np.artist} - ` : '';
    this.reply(bot, userClid, `Now playing: ${artist}${np.title}`);
  }

  // ─── Video Streaming Commands ─────────────────────────────

  private async handleStream(bot: VoiceBot, userClid: number, args: string, requester: TsRequester): Promise<void> {
    if (!args) {
      const presets = Object.keys(STREAM_PRESETS).join(', ');
      this.reply(
        bot,
        userClid,
        `Usage: !stream <url or search terms> [preset]  — Presets: ${presets}. `
        + 'Starts a stream, or queues behind one that is already running. '
        + 'See !streamqueue and !streamskip.',
      );
      return;
    }

    // A URL is always one token; search terms can be several words, so only
    // the LAST word can be an optional preset suffix - and only if it's
    // actually a known preset, otherwise it's just part of the query (e.g.
    // a single-word search isn't mistaken for "no query, just a preset").
    const words = args.split(/\s+/);
    const lastWord = words[words.length - 1];
    const hasPreset = words.length > 1 && lastWord in STREAM_PRESETS;
    const preset = hasPreset ? lastWord : undefined;
    const query = hasPreset ? words.slice(0, -1).join(' ') : args;
    const { blocklist } = await rulesFor(this.prisma, bot, requester);
    const source = await allowedVideoSource(blocklist, await toYtDlpSource(query));

    // Mirrors !play: if something is already running, !stream lines the new
    // video up behind it instead of cutting the current one off for everyone
    // watching. Switching immediately is the web interface's job (and
    // !streamnow's, once that is enabled).
    if (bot.videoStreaming) {
      const queued = bot.enqueueVideo(source, query, requester.name);
      this.reply(bot, userClid, `Added to the stream queue (#${queued.position}): ${query}`);
      return;
    }

    this.reply(bot, userClid, 'Starting video stream...');
    try {
      // Naming a preset picks its resolution AND its frame rate and bitrate;
      // leaving it off uses whatever the admin configured under
      // Settings -> Streaming, which is the case this is tuned for.
      const defaults = await getStreamDefaults(this.prisma, bot.currentConfig.serverConfigId);
      await bot.startVideoStream(
        source,
        preset ?? defaults.preset,
        preset ? undefined : defaults.framerate,
        preset ? undefined : defaults.bitrate,
        query,
        defaults.volume,
      );
      this.reply(bot, userClid, `Video stream started: ${query}`);
    } catch (err: any) {
      this.reply(bot, userClid, `Failed to start stream: ${err.message}`);
    }
  }

  /**
   * Switch the running stream over right now, skipping the queue.
   *
   * Reachable only once 'streamnow' is added to MUSIC_COMMANDS above - see the
   * note there. The web interface exposes the same action already.
   */
  private async handleStreamNow(bot: VoiceBot, userClid: number, args: string, requester: TsRequester): Promise<void> {
    if (!args) {
      this.reply(bot, userClid, 'Usage: !streamnow <url or search terms>  — switches the running stream immediately');
      return;
    }
    if (!bot.videoStreaming) {
      this.reply(bot, userClid, 'No active video stream. Use !stream to start one.');
      return;
    }
    const { blocklist } = await rulesFor(this.prisma, bot, requester);
    await bot.setVideoSource(await allowedVideoSource(blocklist, await toYtDlpSource(args)));
    this.reply(bot, userClid, `Stream source changed to: ${args}`);
  }

  private handleStreamQueue(bot: VoiceBot, userClid: number): void {
    if (!bot.videoStreaming) {
      this.reply(bot, userClid, 'No active video stream.');
      return;
    }
    const nowPlaying = bot.videoNowPlaying;
    const queue = bot.videoQueue;
    const lines = [`Now: ${nowPlaying?.title ?? 'unknown'}`];
    if (queue.length === 0) {
      lines.push('  Nothing queued behind it.');
    } else {
      queue.forEach((item, i) => {
        const who = item.requestedBy ? ` (${item.requestedBy})` : '';
        lines.push(`  ${i + 2}. ${item.title}${who}`);
      });
    }
    this.reply(bot, userClid, lines.join('\n'));
  }

  private async handleStreamSkip(bot: VoiceBot, userClid: number): Promise<void> {
    if (!bot.videoStreaming) {
      this.reply(bot, userClid, 'No active video stream.');
      return;
    }
    const next = await bot.skipVideo();
    this.reply(
      bot,
      userClid,
      next ? `Skipped. Now: ${next.title}` : 'Skipped. Nothing was queued, so the stream stopped.',
    );
  }

  private async handleStopStream(bot: VoiceBot, userClid: number): Promise<void> {
    if (!bot.videoStreaming) {
      this.reply(bot, userClid, 'No active video stream.');
      return;
    }
    await bot.stopVideoStream();
    this.reply(bot, userClid, 'Video stream stopped.');
  }

  private handleViewers(bot: VoiceBot, userClid: number): void {
    const status = bot.videoStreamStatus;
    if (!status.streaming) {
      this.reply(bot, userClid, 'No active video stream.');
      return;
    }
    if (status.viewers.length === 0) {
      this.reply(bot, userClid, 'No viewers connected.');
      return;
    }
    const lines = status.viewers.map((v) => {
      const duration = Math.floor((Date.now() - v.joinedAt) / 1000);
      return `  clid=${v.clid} (${duration}s)`;
    });
    this.reply(bot, userClid, `Viewers (${status.viewerCount}):\n${lines.join('\n')}`);
  }
}
