import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { parseQueryResponse } from '@ts6/common';
import { fileRoutes } from './files.routes.js';
import { errorHandler } from '../middleware/error-handler.js';

// A stand-in for the file repositories of two channels that answers the way a TS6 server did (measured on
// 6.0.0-beta15): it names no path that is gone as such, "makes" a folder where a file is, and moves over existing files.
function fakeTs() {
  const channels: Record<string, Map<string, string>> = {
    1: new Map([['/dir', 'dir'], ['/dir/in.txt', 'in'], ['/file.txt', 'new'], ['/only-here.txt', 'x']]),
    2: new Map([['/file.txt', 'old']]),
  };
  const refuse = (code: number, msg: string, failedPermid?: string) => { throw Object.assign(new Error(`TS error ${code}: ${msg}`), { failedPermid }); };
  const parent = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';
  const answers: Record<string, (p: Record<string, string>) => string> = {
    channelinfo: () => 'channel_banner_gfx_url=',
    ftgetfileinfo: ({ cid, name }) => {
      const found = channels[cid].get(name);
      if (found === undefined) refuse(2051, 'file not found');
      if (found === 'dir') refuse(2048, 'invalid file name');
      return `size=${found!.length}`;
    },
    ftcreatedir: ({ cid, dirname }) => {
      const files = channels[cid];
      if (dirname === '/forbidden') refuse(2568, 'insufficient client permissions', '8');
      if (dirname === '/slow') throw new Error('Command timed out after 10000ms: ftcreatedir cpw=secret');
      if (dirname === '/lost') throw new Error('SSH connection closed');
      if (dirname === '/disk-full') refuse(2052, 'file input/output error');
      if (parent(dirname) !== '/' && !files.has(parent(dirname))) refuse(2052, 'file input/output error');
      if (files.get(dirname) === 'dir') refuse(2050, 'file already exists');
      if (!files.has(dirname)) files.set(dirname, 'dir');
      return '';
    },
    ftdeletefile: ({ cid, name }) => {
      if (!channels[cid].delete(name)) refuse(2054, 'invalid file path');
      return '';
    },
    ftrenamefile: ({ cid, tcid, oldname, newname }) => {
      const content = channels[cid].get(oldname);
      if (content === undefined || (parent(newname) !== '/' && !channels[tcid].has(parent(newname)))) refuse(2052, 'file input/output error');
      channels[cid].delete(oldname);
      channels[tcid].set(newname, content!);
      return '';
    },
  };
  const executeCommand = async (_configId: number, _sid: number, line: string) => {
    const [command, ...rest] = line.split(' ');
    const params = parseQueryResponse(rest.join(' '))[0] ?? {};
    if ((params.cid && !channels[params.cid]) || (params.tcid && !channels[params.tcid])) refuse(768, 'invalid channelID');
    return answers[command](params);
  };
  return { channels, executeCommand };
}

async function withApp(fn: (send: (method: string, path: string, body: object) => Promise<any>, channels: ReturnType<typeof fakeTs>['channels']) => Promise<void>) {
  const ts = fakeTs();
  const app = express();
  app.locals.botEngine = { getEventBridge: () => ts };
  app.locals.connectionPool = { getClient: () => ({ execute: async () => [{ permid: '7', permname: 'b_other' }, { permid: '8', permname: 'i_ft_directory_create_power' }] }) };
  app.use(express.json());
  app.use((req, _res, next) => { (req as any).user = { id: 1, role: 'admin' }; next(); });
  app.use('/servers/:configId/vs/:sid/files', fileRoutes);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/servers/1/vs/1/files`;
  try {
    await fn(async (method, path, body) => {
      const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, ...(await res.json() as object) };
    }, ts.channels);
  } finally {
    server.close();
  }
}

test('a folder that cannot be made: the answer names the reason', () => withApp(async (send, channels) => {
  const mkdir = async (dirname: string, cid = 1) => (await send('POST', `/${cid}/mkdir`, { dirname })).code;
  assert.equal(await mkdir('/new'), undefined);
  assert.equal(channels[1].get('/new'), 'dir');
  assert.equal(await mkdir('/dir'), 2050);
  assert.equal(await mkdir('/file.txt'), 2050, 'a file of that name, where TeamSpeak itself answers "ok"');
  assert.equal(await mkdir('/gone/sub'), 'FOLDER_GONE');
  assert.equal(await mkdir('/disk-full'), 2052, 'nothing is missing, so TeamSpeak\'s own answer stands');
  assert.equal(await mkdir('/x', 99), 768);
  assert.equal((await send('POST', '/1/mkdir', { dirname: '/forbidden' })).failedPermission, 'i_ft_directory_create_power');

  const slow = await send('POST', '/1/mkdir', { dirname: '/slow' });
  assert.deepEqual([slow.status, slow.code], [400, 'QUERY_TIMEOUT']);
  assert.ok(!JSON.stringify(slow).includes('secret'), 'the command itself is not passed on');
  assert.equal(await mkdir('/lost'), 'QUERY_LOST');
}));

test('the folders of an upload each get their reason', () => withApp(async (send) => {
  const { results } = await send('POST', '/1/mkdirs', { dirnames: ['/dir', '/new', '/new/sub', '/file.txt', '/gone/sub'] });
  assert.deepEqual(results.map((r: any) => [r.dirname, r.ok ? r.created : r.code]), [
    ['/dir', false], ['/file.txt', 2050], ['/new', true], ['/gone/sub', 'FOLDER_GONE'], ['/new/sub', true],
  ]);
}));

test('deleting a file that is gone says so', () => withApp(async (send) => {
  assert.equal((await send('DELETE', '/1/file', { name: '/only-here.txt' })).status, 200);
  assert.equal((await send('DELETE', '/1/file', { name: '/only-here.txt' })).code, 'FILE_GONE');
}));

test('moving never replaces a file in the target channel, and names what is missing', () => withApp(async (send, channels) => {
  const move = async (name: string, targetCid = 2) => send('POST', '/1/move', { name, targetCid });
  assert.equal((await move('/file.txt')).code, 'TARGET_EXISTS');
  assert.deepEqual([channels[1].get('/file.txt'), channels[2].get('/file.txt')], ['new', 'old']);
  assert.equal((await move('/gone.txt')).code, 'FILE_GONE');
  assert.equal((await move('/only-here.txt', 99)).code, 'TARGET_CHANNEL_GONE');
  const noFolder = await move('/dir/in.txt');
  assert.deepEqual([noFolder.code, noFolder.details], ['TARGET_FOLDER_GONE', '/dir']);
  assert.equal((await move('/only-here.txt')).status, 200);
  assert.equal(channels[2].get('/only-here.txt'), 'x');
}));
