import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '../generated/prisma/client.js';
import { migrationNames } from '../db-migrate.js';
import { builtInStreamDefaults, getStreamDefaults, getVideoStreamLimit, isValidVideoStreamLimit, parseStreamDefaults, setStreamDefaults, setVideoStreamLimit } from './stream-defaults.js';

const MIGRATION = '20261224003556_stream_settings_per_connection';
const sql = (name: string) => fs.readFileSync(path.join(path.resolve('prisma/migrations'), name, 'migration.sql'), 'utf8');

/** A database as it was before the migration, with two connections and these app-wide settings, then migrated. */
async function migrated(settings: Record<string, string>, use: (prisma: PrismaClient) => Promise<void>) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-stream-')), 'ts6webui.db');
  const db = new DatabaseSync(file);
  const names = migrationNames();
  for (const m of names.slice(0, names.indexOf(MIGRATION))) db.exec(sql(m));
  db.exec(`INSERT INTO "TsServerConfig" ("id", "name", "host", "updatedAt") VALUES (1, 'A', 'a', 0), (2, 'B', 'b', 0)`);
  const add = db.prepare('INSERT INTO "AppSetting" ("key", "value", "updatedAt") VALUES (?, ?, 0)');
  for (const [key, value] of Object.entries(settings)) add.run(key, value);
  for (const m of names.slice(names.indexOf(MIGRATION))) db.exec(sql(m));
  db.close();
  const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });
  try { await use(prisma); } finally { await prisma.$disconnect(); }
}

test('migration: every connection takes over the app-wide values, a key never saved gets the shipped one', async () => {
  await migrated({
    stream_default_preset: '480p', stream_default_framerate: '24', stream_default_bitrate: '900k', stream_default_volume: '0', stream_idle_stop_minutes: '20',
    stream_max_video_minutes: '90', stream_live_audio_enabled: 'false', stream_live_video_enabled: 'true', stream_live_max_minutes: '45',
  }, async (prisma) => {
    const all = { preset: '480p', framerate: 24, bitrate: '900k', volume: 0, idleStopMinutes: 20, maxVideoMinutes: 90, liveAudioEnabled: false, liveVideoEnabled: true, liveMaxMinutes: 45, maxStreams: 0 };
    assert.deepEqual(await getStreamDefaults(prisma, 1), all);
    assert.deepEqual(await getStreamDefaults(prisma, 2), all);
  });
  await migrated({ stream_live_video_enabled: 'true' }, async (prisma) => {
    assert.deepEqual(await getStreamDefaults(prisma, 2), { ...builtInStreamDefaults(), liveVideoEnabled: true });
  });
  await migrated({ webgui_theme: 'x' }, async (prisma) => assert.equal(await prisma.streamSettings.count(), 0));
});

test('a change stays on its connection, leaves the other settings alone, and goes with the connection', async () => {
  await migrated({}, async (prisma) => {
    await setStreamDefaults(prisma, 1, { bitrate: '2M' });
    await setStreamDefaults(prisma, 1, { volume: 0, liveVideoEnabled: true });
    assert.deepEqual(await getStreamDefaults(prisma, 1), { ...builtInStreamDefaults(), bitrate: '2M', volume: 0, liveVideoEnabled: true });
    assert.deepEqual(await getStreamDefaults(prisma, 2), builtInStreamDefaults());
    await prisma.streamSettings.update({ where: { serverConfigId: 1 }, data: { preset: 'gone' } });
    assert.equal((await getStreamDefaults(prisma, 1)).preset, builtInStreamDefaults().preset);
    await prisma.tsServerConfig.delete({ where: { id: 1 } });
    assert.equal(await prisma.streamSettings.count(), 0);
  });
});

test('the limit for the whole manager is one until an admin changes it', async () => {
  await migrated({}, async (prisma) => {
    assert.equal(await getVideoStreamLimit(prisma), 1);
    await setVideoStreamLimit(prisma, 3);
    assert.equal(await getVideoStreamLimit(prisma), 3);
    await prisma.appSetting.update({ where: { key: 'video_stream_limit' }, data: { value: '0' } });
    assert.equal(await getVideoStreamLimit(prisma), 1);
  });
  assert.deepEqual([1, 20, 0, 21, 1.5, '2', null].map(isValidVideoStreamLimit), [true, true, false, false, false, false, false]);
});

test('parseStreamDefaults: only what is named, checked', () => {
  assert.deepEqual(parseStreamDefaults({ bitrate: ' 2M ', other: 1 }), { bitrate: '2M' });
  assert.deepEqual(parseStreamDefaults({ volume: 0, liveAudioEnabled: false }), { volume: 0, liveAudioEnabled: false });
  for (const bad of [
    undefined, {}, { other: 1 }, { preset: '4k' }, { preset: 'toString' }, { framerate: 0 }, { framerate: 121 }, { framerate: '60' }, { bitrate: 'fast' }, { volume: 101 },
    { volume: null }, { idleStopMinutes: 1441 }, { maxVideoMinutes: 0 }, { maxVideoMinutes: 241 }, { liveAudioEnabled: 'true' }, { liveMaxMinutes: -1 }, { maxStreams: 21 },
  ]) assert.throws(() => parseStreamDefaults(bad), { statusCode: 400 }, JSON.stringify(bad));
});
