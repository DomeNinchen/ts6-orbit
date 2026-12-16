import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withBotRoutes } from './bot-routes.test-helpers.js';

// Importing the music routes creates the music folders at MUSIC_DIR, /data/music by default - a temp dir instead.
let tempMusicDir: string | null = null;
if (!process.env.MUSIC_DIR) {
  tempMusicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-music-duplicate-test-'));
  process.env.MUSIC_DIR = tempMusicDir;
}
after(() => { if (tempMusicDir) fs.rmSync(tempMusicDir, { recursive: true, force: true }); });
const { musicBotRoutes } = await import('./music-bots.routes.js');

// Duplicate a music bot (#545): settings and avatar copied, new identity (createBot makes one), autoStart off,
// passwords only on the same connection, default channel only on the same virtual server, rights on both ends.

test('music bot duplicate: what is copied where, and who may', async () => {
  const created: any[] = [];
  const voiceBotManager = { createBot: async (data: unknown) => { created.push(data); return { id: 99 }; }, loudnessBackfill: { start() {} } };
  // A second connection the bot operator has no grant on
  const secondConnection = (db: { exec: (sql: string) => void }) => db.exec(
    "INSERT INTO TsServerConfig (id, name, host, webqueryPort, apiKey, updatedAt) SELECT 2, 'B', host, webqueryPort, apiKey, updatedAt FROM TsServerConfig WHERE id = 1;",
  );
  await withBotRoutes(async ({ prisma, send }) => {
    const src = await prisma.musicBot.create({ data: {
      name: 'Radio', serverConfigId: 1, voicePort: 9987, nickname: 'DJ', serverPassword: 'sp', channelPassword: 'cp', defaultChannel: 'Music',
      autoStart: true, volume: 30, autoplayMode: 'radio', autoplayRadioStationId: null, fairQueue: true, clientPlatform: 'Windows',
      avatarData: new Uint8Array([1, 2, 3]), avatarMimeType: 'image/png', identityData: 'secret',
    } });
    const other = await prisma.musicBot.create({ data: { name: 'Other', serverConfigId: 2 } });
    const dup = (id: number, body: unknown, op = false) => send('POST', `/${id}/duplicate`, body, op);

    // Same virtual server, as the bot operator: everything kept except autoStart and identity
    const same = await dup(src.id, { name: ' Radio (Copy) ' }, true);
    assert.equal(same.status, 201);
    assert.deepEqual(same.body, { id: 99, defaultChannelCleared: false, passwordsCleared: false });
    const c = created.at(-1);
    assert.equal(c.name, 'Radio (Copy)');
    assert.deepEqual([c.serverConfigId, c.voicePort, c.serverPassword, c.channelPassword, c.defaultChannel], [1, 9987, 'sp', 'cp', 'Music']);
    assert.deepEqual([c.autoStart, c.nickname, c.volume, c.fairQueue, c.clientPlatform, c.identity], [false, 'DJ', 30, true, 'Windows', undefined]);
    assert.deepEqual([...c.avatar.data], [1, 2, 3]);

    // Same connection, another virtual server: passwords stay, the default channel goes
    assert.equal((await dup(src.id, { name: 'X', voicePort: 9988 }, true)).body.defaultChannelCleared, true);
    assert.deepEqual([created.at(-1).serverPassword, created.at(-1).defaultChannel], ['sp', undefined]);

    // Another connection (admin): neither passwords nor channel
    const far = await dup(src.id, { name: 'Y', serverConfigId: 2, voicePort: 9987 });
    assert.deepEqual(far.body, { id: 99, defaultChannelCleared: true, passwordsCleared: true });
    assert.deepEqual([created.at(-1).serverPassword, created.at(-1).channelPassword, created.at(-1).defaultChannel], [undefined, undefined, undefined]);

    const before = created.length;
    assert.equal((await dup(src.id, { name: 'Z', serverConfigId: 2 }, true)).status, 403); // no grant on the target
    assert.equal((await dup(other.id, { name: 'Z' }, true)).status, 403); // nor on the source
    assert.equal((await dup(src.id, { name: '' })).status, 400);
    assert.equal((await dup(src.id, { name: 'Z', voicePort: 70000 })).status, 400);
    assert.equal((await dup(src.id, { name: 'Z', serverConfigId: 7 })).status, 404);
    assert.equal(created.length, before);
    // The original is untouched
    assert.equal((await prisma.musicBot.findUniqueOrThrow({ where: { id: src.id } })).autoStart, true);

    // Autoplay radio (#553): a station is one connection's - elsewhere the target's station with that URL, added there once
    const station = await prisma.radioStation.create({ data: { name: 'Jazz', url: 'http://93.184.215.14/jazz', genre: 'Jazz', serverConfigId: 1 } });
    await prisma.musicBot.update({ where: { id: src.id }, data: { autoplayRadioStationId: station.id } });
    await dup(src.id, { name: 'Same' });
    assert.equal(created.at(-1).autoplayRadioStationId, station.id);
    await dup(src.id, { name: 'Far 1', serverConfigId: 2 });
    const onTarget = await prisma.radioStation.findFirstOrThrow({ where: { serverConfigId: 2, url: station.url } });
    assert.deepEqual([created.at(-1).autoplayRadioStationId, onTarget.name, onTarget.genre], [onTarget.id, 'Jazz', 'Jazz']);
    await dup(src.id, { name: 'Far 2', serverConfigId: 2 });
    assert.equal(created.at(-1).autoplayRadioStationId, onTarget.id);
    assert.equal(await prisma.radioStation.count({ where: { serverConfigId: 2 } }), 1);
  }, secondConnection, { path: 'music-bots', router: musicBotRoutes, locals: { voiceBotManager } });
});
