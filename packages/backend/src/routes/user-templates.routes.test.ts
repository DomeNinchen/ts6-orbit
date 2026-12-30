import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { Router } from 'express';
import { withBotRoutes } from './bot-routes.test-helpers.js';
import { botRoutes } from './bots.routes.js';
import { userTemplateRoutes } from './user-templates.routes.js';
import { readServerTemplate } from '../utils/server-template.js';

// Template library (#556): a flow saved once for the whole instance, deployed through the normal import.

const node = (id: string, type: string, config: Record<string, unknown>) => ({ id, type, label: id, config, x: 0, y: 0 });
const both = Router().use('/bots', botRoutes).use('/user-templates', userTemplateRoutes);

test('library: saved without secrets, outlives its original, deploys elsewhere; creator or admin changes it', async () => {
  await withBotRoutes(async ({ prisma, send }) => {
    const sub = await prisma.botFlow.create({ data: { name: 'Sub', kind: 'subflow', serverConfigId: 1, virtualServerId: 1, flowData: JSON.stringify({
      nodes: [node('s', 'subflow_start', { params: [] }), node('mv', 'action_move', { channelId: '5' }), node('x', 'subflow_exit', { name: 'Done' })], edges: [] }) } });
    const flow = await prisma.botFlow.create({ data: { name: 'Welcome', serverConfigId: 1, virtualServerId: 1, flowData: JSON.stringify({
      nodes: [
        node('t', 'trigger_event', { eventName: 'notifycliententerview' }),
        node('call', 'subflow_call', { subflowId: sub.id, params: {} }),
        node('h', 'action_httpRequest', { url: 'https://api.example/x?token=SECRETQUERY', method: 'GET', headers: { Authorization: 'Bearer SECRETHEADER' } }),
      ], edges: [] }) } });

    // The bot operator saves it (bots.manage); object names go along as hints for the target.
    const saved = await send('POST', 'user-templates/flows', { botId: flow.id, name: 'Welcome kit', names: { channel1: ['Lobby'] } }, true);
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal(saved.body.createdByName, 'testbotop');
    assert.equal(saved.body.version, '1.0.0');
    const { file } = (await send('GET', `user-templates/flows/${saved.body.id}`, undefined, true)).body;
    assert.doesNotMatch(file, /SECRETQUERY|SECRETHEADER/, 'no secret in a stored template');
    const tpl = JSON.parse(file);
    assert.equal(tpl.subflows.length, 1);
    assert.deepEqual(tpl.inputs.find((i: any) => i.key === 'channel1').names, ['Lobby']);

    // The original and its subflow go; the entry stays and deploys (admin, the normal import) on virtual server 2.
    await prisma.botFlow.deleteMany({});
    const deployed = await send('POST', 'bots/import', { file, serverConfigId: 1, virtualServerId: 2, values: { channel1: '9' } });
    assert.equal(deployed.status, 201, JSON.stringify(deployed.body));
    const copy = await prisma.botFlow.findUniqueOrThrow({ where: { id: deployed.body.id } });
    assert.equal(copy.enabled, false);
    assert.equal(copy.virtualServerId, 2);
    assert.ok(JSON.parse(copy.flowData).imported, 'marked imported: an admin approves it by switching it on');
    const newSub = await prisma.botFlow.findUniqueOrThrow({ where: { id: deployed.body.subflows[0].id } });
    assert.equal(JSON.parse(newSub.flowData).nodes.find((n: any) => n.id === 'mv').config.channelId, '9');
    assert.equal((await send('POST', 'bots/import', { file, serverConfigId: 1, virtualServerId: 1, values: { channel1: '9' } }, true)).status, 403, 'deploying is admin only');

    // Replacing: the creator or an admin, same template id, next minor version. A file into the library: admin only.
    const again = await prisma.botFlow.create({ data: { name: 'Welcome 2', serverConfigId: 1, virtualServerId: 1, flowData: JSON.stringify({ nodes: [node('t', 'trigger_event', { eventName: 'notifycliententerview' })], edges: [] }) } });
    const replaced = await send('POST', 'user-templates/flows', { botId: again.id, name: 'Welcome kit', replaceId: saved.body.id }, true);
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    assert.equal(replaced.body.version, '1.1.0');
    assert.equal(JSON.parse((await prisma.userTemplate.findUniqueOrThrow({ where: { id: saved.body.id } })).file).id, tpl.id);
    assert.equal((await send('POST', 'user-templates/flows/file', { file }, true)).status, 403);
    const leaky = JSON.parse(file);
    leaky.flow.nodes.find((n: any) => n.id === 'h').config.headers = { Authorization: 'Bearer LEAK' };
    const byAdmin = await send('POST', 'user-templates/flows/file', { file: JSON.stringify(leaky) });
    assert.equal(byAdmin.status, 201, JSON.stringify(byAdmin.body));
    assert.doesNotMatch((await prisma.userTemplate.findUniqueOrThrow({ where: { id: byAdmin.body.id } })).file, /LEAK/, 'a file taken in loses its secrets too');
    assert.equal((await send('POST', 'user-templates/flows', { botId: again.id, name: 'x', replaceId: byAdmin.body.id }, true)).status, 403);
    assert.equal((await send('DELETE', `user-templates/flows/${byAdmin.body.id}`, undefined, true)).status, 403);
    assert.equal((await send('DELETE', `user-templates/flows/${saved.body.id}`, undefined, true)).status, 204);
    assert.equal((await send('DELETE', `user-templates/flows/${byAdmin.body.id}`)).status, 204);
    assert.deepEqual((await send('GET', 'user-templates/flows', undefined, true)).body, []);
    assert.equal((await send('GET', 'user-templates/flows/abc', undefined, true)).status, 404);
  }, (db) => db.exec("INSERT INTO User (id, username, displayName, role, updatedAt) VALUES (1, 'testadmin', 'Admin', 'admin', '2026-01-01')"), { path: '', router: both });
});

test('library: groups and a channel tree from the snapshot of a server, as valid files without ids, members and passwords', async () => {
  // Server group 9 "Fixture Moderators", channel 2 "Fixture Parent" (password) with 3 "Fixture Child" below it.
  const snapshot = JSON.parse(fs.readFileSync(new URL('../utils/__fixtures__/snapshots/a.json', import.meta.url), 'utf8'));
  // Channel 4 "Fixture Other", at the top level, gets the name of channel 3.
  const text = zlib.zstdDecompressSync(Buffer.from(snapshot.data, 'base64')).toString().replaceAll(String.raw`Fixture\sOther`, String.raw`Fixture\sChild`);
  snapshot.data = zlib.zstdCompressSync(Buffer.from(text)).toString('base64');
  const asked: string[] = [];
  const connectionPool = { getClient: () => ({ execute: async (_sid: number, command: string) => { asked.push(command); return [snapshot]; } }) };
  await withBotRoutes(async ({ prisma, send }) => {
    const from = { serverConfigId: 1, virtualServerId: 1 };
    const saved = await send('POST', 'user-templates/server-groups', { ...from, ids: [9, 4711], description: 'from Test' });
    assert.deepEqual([saved.status, saved.body.outcomes], [200, [
      { id: 9, name: 'Fixture Moderators', status: 'ok' }, { id: 4711, name: '#4711', status: 'skipped', reason: 'not-in-snapshot' },
    ]]);
    const [group] = (await send('GET', 'user-templates/server-groups')).body;
    assert.deepEqual([group.name, group.description, group.version, group.file], ['Fixture Moderators', 'from Test', '1.0.0', undefined]);
    const file = readServerTemplate(JSON.parse((await send('GET', `user-templates/server-groups/${group.id}`)).body.file));
    assert.deepEqual([file.serverGroups.length, file.channelGroups.length, file.channels.length], [1, 0, 0]);
    assert.equal(file.serverGroups[0].perms.i_client_talk_power, 42);

    // Only on request in place of the entry of that name, then as its next version.
    await send('POST', 'user-templates/server-groups', { ...from, ids: [9], replace: true });
    await send('POST', 'user-templates/server-groups', { ...from, ids: [9] });
    assert.deepEqual((await prisma.userTemplate.findMany({ orderBy: { id: 'asc' } })).map((e) => [e.id, e.version]), [[group.id, '1.1.0'], [group.id + 1, '1.0.0']]);

    await send('POST', 'user-templates/channels', { ...from, ids: [2] });
    const [tree] = (await send('GET', 'user-templates/channels')).body;
    const { file: raw } = (await send('GET', `user-templates/channels/${tree.id}`)).body;
    const [parent, child, ...more] = readServerTemplate(JSON.parse(raw)).channels;
    assert.deepEqual([parent.fields.channel_name, parent.parent, parent.password, child.fields.channel_name, child.parent, more], ['Fixture Parent', 0, true, 'Fixture Child', parent.ref, []]);
    assert.ok(!raw.includes('channel_password'));

    // Two of the same name, saved together: each keeps an entry of its own, also when they replace older ones.
    for (const _ of [1, 2]) await send('POST', 'user-templates/channels', { ...from, ids: [3, 4], replace: true });
    const same = await prisma.userTemplate.findMany({ where: { kind: 'channel', name: 'Fixture Child' } });
    assert.deepEqual(same.map((e) => e.version), ['1.1.0', '1.1.0']);

    assert.deepEqual((await send('GET', 'user-templates/channel-groups')).body, [], 'every kind has its own list');
    assert.equal((await send('GET', `user-templates/channel-groups/${group.id}`)).status, 404);
    asked.length = 0;
    for (const bad of [{ ids: [9] }, { ...from, ids: [] }, { ...from, ids: ['x'] }, { ...from, ids: [9], replace: 'yes' }, { ...from, ids: [9], description: 5 }]) assert.equal((await send('POST', 'user-templates/server-groups', bad)).status, 400, JSON.stringify(bad));
    for (const [method, path] of [['GET', ''], ['POST', ''], ['GET', `/${group.id}`], ['DELETE', `/${group.id}`]]) assert.equal((await send(method, `user-templates/server-groups${path}`, method === 'POST' ? { ...from, ids: [9] } : undefined, true)).status, 403, 'without the right to edit groups');
    assert.deepEqual(asked, []);
    assert.equal((await send('DELETE', `user-templates/server-groups/${group.id}`)).status, 204);
  }, (db) => db.exec("INSERT INTO User (id, username, displayName, role, updatedAt) VALUES (1, 'testadmin', 'Admin', 'admin', '2026-01-01')"), { path: '', router: both, locals: { connectionPool } });
});
