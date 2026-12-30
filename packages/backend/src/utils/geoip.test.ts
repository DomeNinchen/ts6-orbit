import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '../generated/prisma/client.js';
import { freshDatabase } from '../routes/bot-routes.test-helpers.js';
import { GeoIpService } from './geoip.js';

test('a folder that cannot be created is named in the log; the settings and the monthly check still work', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-geoip-'));
  const file = path.join(tmp, 'ts6webui.db');
  const db = freshDatabase(file);
  db.close();
  const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });
  fs.writeFileSync(path.join(tmp, 'geoip'), 'a file in the way');
  const service = () => new GeoIpService(prisma, { dir: path.join(tmp, 'geoip') });
  const [before, after] = [service(), service()];
  try {
    await before.setSettings({ edition: 'city', autoUpdate: true });
    await after.start();
    assert.equal(errors.mock.callCount(), 1);
    assert.match(String(errors.mock.calls[0].arguments[0]), /folder for the database cannot be created.*EEXIST/);
    const { selectedEdition, autoUpdate } = after.status();
    assert.deepEqual({ selectedEdition, autoUpdate }, { selectedEdition: 'city', autoUpdate: true });
    assert.ok((after as any).timer);
  } finally {
    before.destroy();
    after.destroy();
    await prisma.$disconnect();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
