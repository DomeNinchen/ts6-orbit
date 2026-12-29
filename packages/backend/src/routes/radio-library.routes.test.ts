import { test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Router } from 'express';
import { freshDatabase, withBotRoutes } from './bot-routes.test-helpers.js';
import { radioLibraryRoutes, RADIO_PRESETS } from './radio-library.routes.js';
import { radioStationRoutes } from './radio-stations.routes.js';

// The shared radio station library (#553). Public IP literals for the own stations.
const A = 'http://93.184.215.14/a.mp3';
const B = 'https://93.184.215.14/b.mp3';
const ONE_LIVE = RADIO_PRESETS[0].url;

test('migration: own server stations go into the library once per URL, built-ins and server stations stay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-radio-library-migration-'));
  try {
    const db = freshDatabase(path.join(dir, 'ts6webui.db'), /radio_library/);
    db.exec(`
      INSERT INTO TsServerConfig (id, name, host, webqueryPort, apiKey, updatedAt) SELECT 2, 'B', host, webqueryPort, apiKey, updatedAt FROM TsServerConfig WHERE id = 1;
      INSERT INTO RadioStation (id, name, url, genre, serverConfigId, createdAt) VALUES
        (1, 'Alpha', '${A}', 'Rock', 1, '2026-01-01'),
        (2, '1LIVE', '${ONE_LIVE}', 'Pop/Rock', 1, '2026-01-01'),
        (3, 'Alpha again', '${A}', NULL, 2, '2026-01-02'),
        (4, 'Beta', '${B}', NULL, 2, '2026-01-02');
      INSERT INTO MusicBot (id, name, serverConfigId, autoplayMode, autoplayRadioStationId, updatedAt) VALUES (1, 'DJ', 2, 'radio', 3, '2026-01-01');
    `);
    const sql = fs.readFileSync(path.resolve('prisma/migrations/20261216120000_radio_library/migration.sql'), 'utf8');
    db.exec(sql);
    assert.deepEqual(
      db.prepare('SELECT name, url, genre FROM RadioLibraryStation ORDER BY url').all().map((r) => ({ ...r })),
      [{ name: 'Alpha', url: A, genre: 'Rock' }, { name: 'Beta', url: B, genre: null }],
    );
    // The selection per server, its ids and the bot's autoplay station are unchanged
    assert.deepEqual(db.prepare('SELECT id FROM RadioStation ORDER BY id').all().map((r) => r.id), [1, 2, 3, 4]);
    assert.equal(db.prepare('SELECT autoplayRadioStationId AS s FROM MusicBot WHERE id = 1').get()!.s, 3);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('library routes: own stations, built-ins only hidden, server stations join the library', async (t) => {
  // The built-in stations have real names.
  t.mock.method(dns.promises, 'lookup', async () => [{ address: '93.184.215.14', family: 4 }]);
  const both = Router();
  both.use('/radio-library', radioLibraryRoutes);
  both.use('/servers/:configId/radio-stations', radioStationRoutes);
  await withBotRoutes(async ({ prisma, send }) => {
    const list = async () => (await send('GET', '/radio-library')).body as any[];
    const initial = await list();
    assert.equal(initial.length, RADIO_PRESETS.length);
    assert.ok(initial.every((e) => e.builtIn && e.id === null && !e.hidden));

    // Own station, as the bot operator (music.manage)
    const created = await send('POST', '/radio-library', { name: ' Alpha ', url: A, genre: 'Rock' }, true);
    assert.equal(created.status, 201);
    assert.equal(created.body.name, 'Alpha');
    assert.equal((await send('POST', '/radio-library', { name: 'Again', url: A })).status, 409);
    assert.equal((await send('POST', '/radio-library', { name: 'Built in', url: ONE_LIVE })).status, 409);
    assert.equal((await send('POST', '/radio-library', { name: 'X', url: 'ftp://93.184.215.14/x' })).status, 400);
    assert.equal((await send('POST', '/radio-library', { name: 'X', url: 'http://127.0.0.1/x' })).status, 400);
    assert.equal((await send('POST', '/radio-library', { name: 'x'.repeat(101), url: B })).status, 400);
    assert.equal((await send('POST', '/radio-library', { url: B })).status, 400);

    // Edit changes the library entry only
    const server = await prisma.radioStation.create({ data: { name: 'Alpha', url: A, serverConfigId: 1 } });
    const edited = await send('PUT', `/radio-library/${created.body.id}`, { name: 'Alpha FM', url: A, genre: '' });
    assert.equal(edited.status, 200);
    assert.deepEqual([edited.body.name, edited.body.genre], ['Alpha FM', null]);
    assert.equal((await prisma.radioStation.findUniqueOrThrow({ where: { id: server.id } })).name, 'Alpha');
    assert.equal((await send('PUT', '/radio-library/999', { name: 'X', url: B })).status, 404);

    // Hide and show a built-in station, for the whole instance
    assert.equal((await send('PUT', '/radio-library/hidden', { url: ONE_LIVE, hidden: true }, true)).status, 200);
    assert.equal((await list()).find((e) => e.url === ONE_LIVE).hidden, true);
    assert.equal((await send('PUT', '/radio-library/hidden', { url: A, hidden: true })).status, 400); // own ones are deleted, not hidden
    assert.equal((await send('PUT', '/radio-library/hidden', { url: ONE_LIVE, hidden: false })).status, 200);
    assert.equal((await list()).find((e) => e.url === ONE_LIVE).hidden, false);

    // A station added on a server joins the library, once per URL; a built-in one does not
    assert.equal((await send('POST', '/servers/1/radio-stations', { name: 'Beta', url: B })).status, 201);
    assert.equal((await send('POST', '/servers/1/radio-stations', { name: '1LIVE', url: ONE_LIVE })).status, 201);
    assert.equal((await send('POST', '/servers/1/radio-stations', { name: 'Alpha copy', url: A })).status, 201);
    assert.deepEqual((await list()).filter((e) => !e.builtIn).map((e) => e.name), ['Alpha FM', 'Beta']);

    // Deleting from the library keeps the servers' copies
    assert.equal((await send('DELETE', `/radio-library/${created.body.id}`)).status, 200);
    assert.equal((await send('DELETE', `/radio-library/${created.body.id}`)).status, 404);
    assert.equal(await prisma.radioStation.count({ where: { url: A } }), 2);
    assert.deepEqual((await list()).filter((e) => !e.builtIn).map((e) => e.name), ['Beta']);
  }, undefined, { path: 'x', router: both });
});
