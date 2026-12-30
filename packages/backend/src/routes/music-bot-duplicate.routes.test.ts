import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withBotRoutes } from './bot-routes.test-helpers.js';

// Nothing may land in /data/music, the default of MUSIC_DIR. It is read at import, so the import comes after this.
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
      autoStart: true, volume: 30, autoplayMode: 'radio', autoplayRadioStationId: null, fairQueue: true, keepReconnecting: true, clientPlatform: 'Windows',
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
    assert.deepEqual([c.autoStart, c.nickname, c.volume, c.fairQueue, c.keepReconnecting, c.clientPlatform, c.identity], [false, 'DJ', 30, true, true, 'Windows', undefined]);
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

// Template library (#556): a bot's settings saved for the whole instance and deployed like a copy onto another server.
test('music bot templates: no identity, passwords or channel stored; outlive the bot; deploy and rights', async () => {
  const created: any[] = [];
  const voiceBotManager = { createBot: async (data: unknown) => { created.push(data); return { id: 99 }; }, loudnessBackfill: { start() {} } };
  const setup = (db: { exec: (sql: string) => void }) => db.exec(
    "INSERT INTO TsServerConfig (id, name, host, webqueryPort, apiKey, updatedAt) SELECT 2, 'B', host, webqueryPort, apiKey, updatedAt FROM TsServerConfig WHERE id = 1;"
    + "INSERT INTO User (id, username, displayName, role, updatedAt) VALUES (1, 'testadmin', 'Admin', 'admin', '2026-01-01');",
  );
  await withBotRoutes(async ({ prisma, send }) => {
    const station = await prisma.radioStation.create({ data: { name: 'Jazz', url: 'http://93.184.215.14/jazz', genre: 'Jazz', serverConfigId: 1 } });
    const src = await prisma.musicBot.create({ data: {
      name: 'Radio', serverConfigId: 1, voicePort: 9987, nickname: 'DJ', serverPassword: 'SRVPASS', channelPassword: 'CHANPASS', defaultChannel: 'MusicRoom',
      autoStart: true, volume: 30, autoplayMode: 'radio', autoplayRadioStationId: station.id, clientPlatform: 'Windows',
      avatarData: new Uint8Array([1, 2, 3]), avatarMimeType: 'image/png', identityData: 'PRIVATEKEY',
    } });

    const saved = await send('POST', '/templates', { botId: src.id, name: 'DJ kit' }, true);
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.deepEqual([saved.body.version, saved.body.createdByName], ['1.0.0', 'testbotop']);
    const { file } = await prisma.userTemplate.findUniqueOrThrow({ where: { id: saved.body.id } });
    assert.doesNotMatch(file, /SRVPASS|CHANPASS|MusicRoom|PRIVATEKEY/, 'never identity, passwords or default channel');

    // The bot and its station go; the template stays and deploys with a new identity, settings and avatar.
    await prisma.musicBot.delete({ where: { id: src.id } });
    await prisma.radioStation.delete({ where: { id: station.id } });
    assert.equal((await send('GET', '/templates', undefined, true)).body.length, 1);
    const dep = await send('POST', `/templates/${saved.body.id}/deploy`, { name: 'DJ 2', serverConfigId: 1, voicePort: 9987 }, true);
    assert.equal(dep.status, 201, JSON.stringify(dep.body));
    const c = created.at(-1);
    assert.deepEqual([c.name, c.nickname, c.volume, c.clientPlatform, c.autoStart, c.identity, c.serverPassword, c.defaultChannel], ['DJ 2', 'DJ', 30, 'Windows', false, undefined, undefined, undefined]);
    assert.deepEqual([...c.avatar.data], [1, 2, 3]);
    const again = await prisma.radioStation.findFirstOrThrow({ where: { serverConfigId: 1, url: station.url } });
    assert.equal(c.autoplayRadioStationId, again.id, 'station found or added on the target by URL');

    // Rights: the target needs a grant; replace and delete are the creator's or an admin's.
    assert.equal((await send('POST', `/templates/${saved.body.id}/deploy`, { name: 'X', serverConfigId: 2, voicePort: 9987 }, true)).status, 403);
    assert.equal((await send('POST', `/templates/${saved.body.id}/deploy`, { name: 'X', serverConfigId: 2, voicePort: 9987 })).status, 201);
    const bot2 = await prisma.musicBot.create({ data: { name: 'Two', serverConfigId: 1 } });
    const byAdmin = await send('POST', '/templates', { botId: bot2.id, name: 'Admin kit' });
    assert.equal((await send('POST', '/templates', { botId: bot2.id, name: 'x', replaceId: byAdmin.body.id }, true)).status, 403);
    assert.equal((await send('DELETE', `/templates/${byAdmin.body.id}`, undefined, true)).status, 403);
    const replaced = await send('POST', '/templates', { botId: bot2.id, name: 'DJ kit', replaceId: saved.body.id }, true);
    assert.deepEqual([replaced.status, replaced.body.version], [200, '1.1.0']);
    assert.equal((await send('DELETE', `/templates/${saved.body.id}`, undefined, true)).status, 204);
    assert.equal((await send('POST', '/templates/abc/deploy', { name: 'X', serverConfigId: 1, voicePort: 9987 })).status, 404);
  }, setup, { path: 'music-bots', router: musicBotRoutes, locals: { voiceBotManager } });
});
