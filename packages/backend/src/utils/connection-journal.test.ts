import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '../generated/prisma/client.js';
import { migrationNames } from '../db-migrate.js';
import { listCountries, listJournal, listJournalByIp, type JournalFilters } from './connection-journal.js';

test('a chosen server narrows the TeamSpeak rows and never hides a web sign-in (#596)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-journal-')), 'ts6webui.db');
  const db = new DatabaseSync(file);
  for (const m of migrationNames()) db.exec(fs.readFileSync(path.join(path.resolve('prisma/migrations'), m, 'migration.sql'), 'utf8'));
  db.close();
  const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });
  try {
    const ts = (username: string, serverConfigId: number, virtualServerId: number, country: string) =>
      ({ source: 'ts', event: 'ts-session', result: 'success', username, ip: '192.0.2.1', serverConfigId, virtualServerId, serverName: `S${serverConfigId}`, country });
    await prisma.connectionJournalEntry.createMany({ data: [
      ts('ann', 1, 1, 'DE'), ts('ben', 1, 2, 'FR'), ts('cleo', 2, 1, 'PL'),
      { source: 'web', event: 'login', result: 'failure', username: 'anon', ip: '192.0.2.9', country: 'US' },
    ] });
    const names = async (filters: Partial<JournalFilters>) =>
      (await listJournal(prisma, { range: 'all', ...filters }, 'at', 'asc', 1, 50)).entries.map((e) => e.username).sort();

    assert.deepEqual(await names({}), ['ann', 'anon', 'ben', 'cleo']);
    assert.deepEqual(await names({ serverConfigId: 1 }), ['ann', 'anon', 'ben']);
    assert.deepEqual(await names({ serverConfigId: 1, virtualServerId: 2 }), ['anon', 'ben']);
    // The other filters still narrow what is left, the search included (it is an OR of its own).
    assert.deepEqual(await names({ serverConfigId: 1, source: 'ts' }), ['ann', 'ben']);
    assert.deepEqual(await names({ serverConfigId: 1, source: 'web' }), ['anon']);
    assert.deepEqual(await names({ serverConfigId: 1, q: 'an' }), ['ann', 'anon']);
    assert.deepEqual(await names({ serverConfigId: 2, q: 'an' }), ['anon']);
    assert.deepEqual(await names({ serverConfigId: 1, online: true }), ['ann', 'ben']);

    const byIp = await listJournalByIp(prisma, { range: 'all', serverConfigId: 2 }, 'ip', 'asc', 1, 50);
    assert.deepEqual(byIp.rows.map((r) => [r.ip, r.total]), [['192.0.2.1', 1], ['192.0.2.9', 1]]);
    assert.deepEqual((await listCountries(prisma, { serverConfigId: 1, virtualServerId: 1 })).map((c) => c.country), ['DE', 'US']);
    assert.equal((await listCountries(prisma)).length, 4);
  } finally { await prisma.$disconnect(); }
});
