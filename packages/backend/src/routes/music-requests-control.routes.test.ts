import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { portalDefaults } from '@ts6/common';
import { withBotRoutes } from './bot-routes.test-helpers.js';
import { signPortalAccess } from '../utils/portal-auth.js';

// Issue #704 against a real database: who may change the blocklist, what a bot's limits accept, what is
// skipped of a playlist, the exempt groups, and the portal page with the own favorites.

let tempMusicDir: string | null = null;
if (!process.env.MUSIC_DIR) {
  tempMusicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-music-requests-test-'));
  process.env.MUSIC_DIR = tempMusicDir;
}
after(() => { if (tempMusicDir) fs.rmSync(tempMusicDir, { recursive: true, force: true }); });
const { Router } = await import('express');
const { musicBotRoutes } = await import('./music-bots.routes.js');
const { musicBlocklistRoutes } = await import('./music-blocklist.routes.js');
const { portalErrors, portalRoutes } = await import('./portal.routes.js');
const { lookUpItem, placeRequest, requestLimiter } = await import('../voice/music-requests.js');
const { saveFavorite } = await import('../voice/music-favorites.js');
const { Blocklist } = await import('../voice/music-blocklist.js');
const { PlayQueue } = await import('../voice/playlist/queue.js');

function standInBot(id: number, port = 9987) {
  const bot: any = {
    id, status: 'connected', queue: new PlayQueue(), nowPlaying: null, currentConfig: { serverConfigId: 1, serverPort: port, nickname: `Bot ${id}` },
    updateConfig() {},
    playItem: async (item: any) => { bot.nowPlaying = item; bot.status = 'playing'; },
    play: async (item: any) => { bot.nowPlaying = item; bot.status = 'playing'; },
  };
  return bot;
}

test('blocklist: read with music.manage, changed by admins only, checked by the web player and playlists', async () => {
  const bot = standInBot(1);
  const router = Router();
  router.use('/blocklist/:configId', musicBlocklistRoutes);
  router.use('/bots', musicBotRoutes);
  await withBotRoutes(async ({ prisma, send }) => {
    await prisma.musicBot.create({ data: { id: 1, name: 'A', serverConfigId: 1 } });
    assert.equal((await send('POST', '/blocklist/1', { kind: 'word', value: 'nope' }, true)).status, 403);
    const added = await send('POST', '/blocklist/1', { kind: 'word', value: ' Christmas ' });
    assert.deepEqual([added.status, added.body.value], [201, 'christmas']);
    assert.equal((await send('POST', '/blocklist/1', { kind: 'word', value: 'CHRISTMAS' })).body.code, 'BLOCK_EXISTS');
    assert.equal((await send('POST', '/blocklist/1', { kind: 'title', value: 'x' })).status, 400);
    assert.equal((await send('GET', '/blocklist/1', undefined, true)).body.length, 1);

    const song = (title: string) => prisma.song.create({ data: { title, filePath: `/x/${title}.mp3`, serverConfigId: 1 } });
    const [bad, good] = [await song('Last Christmas'), await song('Summer')];
    const mixed = await prisma.playlist.create({ data: { name: 'Mix', songs: { create: [{ songId: bad.id, position: 0 }, { songId: good.id, position: 1 }] } } });
    const refused = await send('POST', '/bots/1/queue', { songId: bad.id });
    assert.deepEqual([refused.status, refused.body.code], [403, 'MUSIC_BLOCKED_WORD']);
    assert.equal(bot.queue.length, 0);
    const loaded = await send('POST', '/bots/1/queue/playlist', { playlistId: mixed.id });
    assert.deepEqual([loaded.status, loaded.body.blocked], [200, 1], JSON.stringify(loaded.body));
    assert.deepEqual(bot.queue.getAll().map((i: any) => i.title), ['Summer']);

    assert.equal((await send('DELETE', `/blocklist/1/${added.body.id}`, undefined, true)).status, 403);
    assert.equal((await send('DELETE', `/blocklist/2/${added.body.id}`)).status, 404, 'not through another connection');
    assert.equal((await send('DELETE', `/blocklist/1/${added.body.id}`)).status, 204);
    assert.equal((await send('POST', '/bots/1/queue', { songId: bad.id })).status, 200, 'positive control');

    for (const body of [{ requestLimitCount: -1 }, { requestLimitCount: 1.5 }, { requestLimitMinutes: 0 }, { requestQueueMax: '3' }, { requestExemptGroups: '6;7' }]) {
      assert.equal((await send('PUT', '/bots/1', body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await send('PUT', '/bots/1', { requestLimitCount: 2, requestLimitMinutes: 5, requestQueueMax: 3, requestExemptGroups: '6,7' }, true)).status, 200);
    const row = await prisma.musicBot.findUniqueOrThrow({ where: { id: 1 } });
    assert.deepEqual([row.requestLimitCount, row.requestLimitMinutes, row.requestQueueMax, row.requestExemptGroups], [2, 5, 3, '6,7']);
  }, undefined, { path: 'x', router, locals: { voiceBotManager: { getBot: (id: number) => (id === 1 ? bot : undefined), loudnessBackfill: { start() {} } } } });
});

test('requests: limit at N+1, queue maximum without the playing title, exempt groups free of both and of the blocklist', async () => {
  await withBotRoutes(async ({ prisma }) => {
    await prisma.musicBot.create({ data: { id: 1, name: 'A', serverConfigId: 1, requestLimitCount: 4, requestQueueMax: 2, requestExemptGroups: '6' } });
    await prisma.musicBlockEntry.create({ data: { serverConfigId: 1, kind: 'word', value: 'bad' } });
    (requestLimiter as any).made.clear();
    const bot = standInBot(1);
    const ask = (uid: string, groups: string | null, title = 'ok') => placeRequest(prisma, bot, { key: `ts:${uid}`, name: uid, groups: async () => groups }, async (blocklist) => {
      blocklist.check({ texts: [title] });
      return { id: title, title, filePath: '/x', source: 'local' as const };
    });
    assert.equal((await ask('a', '7')).queued, false, 'starts right away');
    assert.equal((await ask('a', '7')).queued, true);
    await assert.rejects(ask('a', '7', 'bad'), (e: any) => e.code === 'MUSIC_BLOCKED_WORD');
    await ask('a', '7');
    await assert.rejects(ask('a', '7'), (e: any) => e.code === 'QUEUE_LIMIT');
    await ask('b', '7');
    bot.queue.next(); bot.queue.next();
    await ask('a', '7'); // the 4th that counted: refused ones do not
    bot.queue.next(); bot.queue.next();
    await assert.rejects(ask('a', '7'), (e: any) => e.code === 'REQUEST_LIMIT');
    await assert.rejects(ask('a', null), (e: any) => e.code === 'REQUEST_LIMIT', 'unknown groups are not exempt');
    for (let i = 0; i < 5; i++) await ask('a', '7,6', 'bad');
    bot.status = 'stopped';
    await assert.rejects(ask('c', '6'), (e: any) => e.code === 'BOT_NOT_CONNECTED');
  });
});

test('!fav: the playing title, or another one while it plays; a blocked link is refused before it is looked up', async () => {
  const bot = standInBot(1);
  const track = (id: string) => ({ id: `yt_${id}`, title: id, filePath: '', source: 'youtube' as const, sourceUrl: `https://www.youtube.com/watch?v=${id}` });
  await withBotRoutes(async ({ prisma }) => {
    await assert.rejects(saveFavorite(prisma, bot, 'U='), /Nothing is playing/);
    bot.nowPlaying = track('playing0000');
    assert.deepEqual(await saveFavorite(prisma, bot, 'U=', track('linked00000')), { title: 'linked00000', number: 1, added: true });
    assert.deepEqual(await saveFavorite(prisma, bot, 'U='), { title: 'playing0000', number: 2, added: true });
    assert.deepEqual(await saveFavorite(prisma, bot, 'U=', track('linked00000')), { title: 'linked00000', number: 1, added: false });
    await assert.rejects(lookUpItem(new Blocklist([{ kind: 'domain', value: 'example.com' }]), 'https://example.com/x'), { code: 'MUSIC_BLOCKED_DOMAIN' });
  });
});

test('portal favorites: the own list only, bots of the own virtual server, the right of !play', async () => {
  const bots = [standInBot(1), standInBot(2, 9988), standInBot(3)];
  bots[2].status = 'stopped';
  let groups = '8';
  const ts = { execute: async (_sid: number, command: string) => {
    if (command === 'serverlist') return [{ virtualserver_id: '1', virtualserver_port: '9987' }, { virtualserver_id: '2', virtualserver_port: '9988' }];
    if (command === 'servergroupsbyclientid') return groups.split(',').map((sgid) => ({ cldbid: '5', name: `g${sgid}`, sgid }));
    if (command === 'serverinfo') return [{ virtualserver_name: 'VS', virtualserver_default_server_group: '8' }];
    return [];
  } };
  const router = Router();
  router.use(portalRoutes, portalErrors);
  const locals = {
    connectionPool: { tryGetClient: () => ts, getClient: () => ts, getBotClient: () => ts },
    voiceBotManager: { listBots: () => bots.map((b) => ({ id: b.id })), getBot: (id: number) => bots.find((b) => b.id === id) },
  };
  let base = '';
  const saveBase = Router().use((req, _res, next) => { base = `http://${req.headers.host}${req.baseUrl}`; next(); }, router);
  await withBotRoutes(async ({ prisma, send }) => {
    await prisma.portalSettings.create({ data: { serverConfigId: 1, sid: 1, settings: JSON.stringify({ ...portalDefaults(), enabled: true, features: { favorites: { enabled: true, groups: [] } } }) } });
    const user = await prisma.portalUser.create({ data: { serverConfigId: 1, sid: 1, uid: 'U=', cldbid: 5, nickname: 'Anna', lastLoginAt: new Date() } });
    const song = await prisma.song.create({ data: { title: 'Mine', filePath: '/x/mine.mp3', serverConfigId: 1 } });
    for (const uid of ['U=', 'V=']) await prisma.musicFavorite.create({ data: { serverConfigId: 1, uid, key: `song:${song.id}`, title: `of ${uid}`, songId: song.id } });
    await send('GET', '/favorites');
    const call = async (method: string, url: string, body?: unknown) => {
      const res = await fetch(base + url, { method, headers: { authorization: `Bearer ${signPortalAccess(user)}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: res.status === 204 ? null : await res.json() as any };
    };
    assert.equal((await send('GET', '/favorites')).status, 401);
    const view = await call('GET', '/favorites');
    assert.equal(view.status, 200, JSON.stringify(view.body));
    assert.deepEqual(view.body.favorites.map((f: any) => f.title), ['of U=']);
    assert.deepEqual([view.body.mayPlay, view.body.bots.map((b: any) => b.id)], [true, [1]]);

    const [own] = view.body.favorites;
    const other = (await prisma.musicFavorite.findFirstOrThrow({ where: { uid: 'V=' } })).id;
    assert.equal((await call('POST', `/favorites/${other}/play`, { botId: 1 })).status, 404);
    assert.equal((await call('DELETE', `/favorites/${other}`)).status, 404);
    for (const botId of [2, 3, 9]) assert.equal((await call('POST', `/favorites/${own.id}/play`, { botId })).body.code, 'BOT_GONE');
    const played = await call('POST', `/favorites/${own.id}/play`, { botId: 1 });
    assert.deepEqual([played.status, played.body.queued], [200, false], JSON.stringify(played.body));
    assert.deepEqual((await call('POST', `/favorites/${own.id}/play`, { botId: 1 })).body, { queued: true, position: 1 });
    assert.deepEqual(bots[0].queue.getAll()[0].requestedBy, { key: 'ts:U=', name: 'Anna' });

    await prisma.botCommandPermission.create({ data: { serverConfigId: 1, command: 'play', allowedGroupIds: '6' } });
    assert.equal((await call('GET', '/favorites')).body.mayPlay, false);
    assert.equal((await call('POST', `/favorites/${own.id}/play`, { botId: 1 })).body.code, 'PLAY_NOT_ALLOWED');
    groups = '8,6';
    assert.equal((await call('POST', `/favorites/${own.id}/play`, { botId: 1 })).status, 200, 'positive control');
    assert.equal((await call('DELETE', `/favorites/${own.id}`)).status, 204);
    assert.equal(await prisma.musicFavorite.count(), 1);
    await prisma.song.delete({ where: { id: song.id } });
    assert.equal(await prisma.musicFavorite.count(), 0, 'a deleted library song takes its favorites along');
  }, undefined, { path: 'portal', router: saveBase, locals });
});
