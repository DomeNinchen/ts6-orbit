import { MUSIC_FAVORITES_MAX } from '@ts6/common';
import type { MusicFavorite, PrismaClient, Song } from '../generated/prisma/client.js';
import { AppError } from '../middleware/error-handler.js';
import { type Blocklist, linkKey, songFacts } from './music-blocklist.js';
import { fromLink } from './music-requests.js';
import type { QueueItem } from './playlist/queue.js';
import type { VoiceBot } from './voice-bot.js';

// Personal favorites (#704), per TeamSpeak identity and server connection. Their number in chat is their place in this list.

export function listFavorites(prisma: PrismaClient, serverConfigId: number, uid: string): Promise<MusicFavorite[]> {
  return prisma.musicFavorite.findMany({ where: { serverConfigId, uid }, orderBy: { id: 'asc' } });
}

/** Saves a title, by default the one the bot is playing; `added` is false when the client had it already. */
export async function saveFavorite(prisma: PrismaClient, bot: VoiceBot, uid: string, item = bot.nowPlaying): Promise<{ title: string; number: number; added: boolean }> {
  if (!item) throw new AppError(400, 'Nothing is playing. !fav <link> saves a title without playing it.');
  if (item.source === 'radio') throw new AppError(400, 'Radio stations cannot be saved as a favorite. Use !radio to list and play them.');
  const { serverConfigId } = bot.currentConfig;
  const { title, artist = null } = item;
  const link = item.sourceUrl ? linkKey(item.sourceUrl) : null;
  let entry: { key: string; url?: string; songId?: number };
  if (link) {
    entry = { key: link, url: item.sourceUrl };
  } else {
    const songs = await prisma.song.findMany({ where: { filePath: item.filePath }, select: { id: true, serverConfigId: true } });
    const song = songs.find((s) => s.serverConfigId === serverConfigId) ?? songs[0];
    if (!song) throw new AppError(400, 'This title has no link and is not in the music library, so it cannot be saved.');
    entry = { key: `song:${song.id}`, songId: song.id };
  }

  const before = await listFavorites(prisma, serverConfigId, uid);
  const known = before.findIndex((f) => f.key === entry.key);
  if (known >= 0) return { title, number: known + 1, added: false };
  if (before.length >= MUSIC_FAVORITES_MAX) throw new AppError(409, `You already have ${MUSIC_FAVORITES_MAX} favorites, that is the most.`);
  await prisma.musicFavorite.upsert({
    where: { serverConfigId_uid_key: { serverConfigId, uid, key: entry.key } },
    create: { serverConfigId, uid, title, artist, ...entry },
    update: {},
  });
  return { title, number: before.length + 1, added: true };
}

export const songItem = (song: Song): QueueItem => ({
  id: String(song.id),
  title: song.title,
  artist: song.artist ?? undefined,
  duration: song.duration ?? undefined,
  filePath: song.filePath,
  source: song.source as QueueItem['source'],
  sourceUrl: song.sourceUrl ?? undefined,
});

/** Loads a favorite for placeRequest. */
export const fromFavorite = (prisma: PrismaClient, bot: VoiceBot, favorite: MusicFavorite) => async (blocklist: Blocklist): Promise<QueueItem> => {
  if (favorite.url) return fromLink(prisma, bot, favorite.url)(blocklist);
  const song = favorite.songId ? await prisma.song.findUnique({ where: { id: favorite.songId } }) : null;
  if (!song) throw new AppError(404, 'This title is no longer in the music library');
  blocklist.check(songFacts(song));
  return songItem(song);
};
