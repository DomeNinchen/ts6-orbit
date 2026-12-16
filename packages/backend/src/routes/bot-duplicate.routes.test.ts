import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBotRoutes } from './bot-routes.test-helpers.js';

// Duplicate (#545): a flow with its subflows onto the same or another virtual server, built like export + import.

const node = (id: string, type: string, config: Record<string, unknown>) => ({ id, type, label: id, config, x: 0, y: 0 });

// The bot operator's grant covers only virtual server 1.
const onlyVs1 = (db: { exec: (sql: string) => void }) => db.exec(
  'UPDATE UserServerAccess SET allVirtualServers = 0 WHERE userId = 2; INSERT INTO UserVirtualServerAccess (accessId, sid) SELECT id, 1 FROM UserServerAccess WHERE userId = 2;',
);

test('duplicate: subflows new, ids and secrets mapped, disabled, original unchanged, rights', async () => {
  await withBotRoutes(async ({ prisma, send }) => {
    const dup = (id: number, body: unknown, op = false) => send('POST', `/${id}/duplicate`, body, op);
    // Source on VS 1: flow -> subflow A -> subflow B; a channel id, a vault secret and a global variable.
    const sfB = await prisma.botFlow.create({ data: { name: 'Sub B', kind: 'subflow', serverConfigId: 1, virtualServerId: 1, flowData: JSON.stringify({
      nodes: [node('s', 'subflow_start', { params: [] }), node('mv', 'action_move', { channelId: '5' }), node('x', 'subflow_exit', { name: 'Done' })], edges: [] }) } });
    const sfA = await prisma.botFlow.create({ data: { name: 'Sub A', kind: 'subflow', serverConfigId: 1, virtualServerId: 1, flowData: JSON.stringify({
      nodes: [node('s', 'subflow_start', { params: [] }), node('call', 'subflow_call', { subflowId: sfB.id, params: {} }), node('x', 'subflow_exit', { name: 'Done' })], edges: [] }) } });
    const sourceFlow = {
      nodes: [
        node('t', 'trigger_event', { eventName: 'notifycliententerview' }),
        node('call', 'subflow_call', { subflowId: sfA.id, params: {} }),
        node('h', 'action_httpRequest', { url: 'https://api.example/{{secret.api}}?n={{global.counter}}', method: 'GET' }),
      ],
      edges: [],
    };
    const source = await prisma.botFlow.create({ data: { name: 'Welcome', serverConfigId: 1, virtualServerId: 1, enabled: true, flowData: JSON.stringify(sourceFlow) } });
    const before = await prisma.botFlow.findUniqueOrThrow({ where: { id: source.id } });
    await prisma.botSecret.create({ data: { serverConfigId: 1, virtualServerId: 2, name: 'api2', value: 'x', allowedHosts: 'api.example' } });

    // Another virtual server, as admin: channel picked anew, secret mapped onto the target's.
    const other = await dup(source.id, { name: 'Welcome (Copy)', serverConfigId: 1, virtualServerId: 2, values: { channel1: '9' }, secretMap: { api: 'api2' } });
    assert.equal(other.status, 201, JSON.stringify(other.body));
    assert.deepEqual(other.body.missingSecrets, []);
    assert.deepEqual(other.body.missingGlobals, ['counter']);
    const copy = await prisma.botFlow.findUniqueOrThrow({ where: { id: other.body.id } });
    assert.equal(copy.enabled, false);
    assert.equal(copy.virtualServerId, 2);
    assert.equal(copy.approvedAt, null);
    const copyData = JSON.parse(copy.flowData);
    assert.ok(copyData.imported, 'another virtual server: marked imported, an admin approves it by switching it on');
    assert.match(copyData.nodes.find((n: any) => n.id === 'h').config.url, /\{\{secret\.api2\}\}/);
    const subs = other.body.subflows as { id: number; name: string }[];
    assert.equal(subs.length, 2);
    assert.ok(subs.every((s) => s.id !== sfA.id && s.id !== sfB.id), 'subflows are new');
    const newA = subs.find((s) => s.name === 'Sub A')!;
    const newB = subs.find((s) => s.name === 'Sub B')!;
    assert.equal(copyData.nodes.find((n: any) => n.id === 'call').config.subflowId, newA.id);
    const copyA = JSON.parse((await prisma.botFlow.findUniqueOrThrow({ where: { id: newA.id } })).flowData);
    assert.equal(copyA.nodes.find((n: any) => n.id === 'call').config.subflowId, newB.id);
    const copyB = await prisma.botFlow.findUniqueOrThrow({ where: { id: newB.id } });
    assert.equal(copyB.virtualServerId, 2);
    assert.equal(copyB.kind, 'subflow');
    assert.equal(JSON.parse(copyB.flowData).nodes.find((n: any) => n.id === 'mv').config.channelId, '9');
    assert.deepEqual((await prisma.botFlowVersion.findMany({ where: { flowId: copy.id } })).map((v) => v.source), ['duplicate']);
    // The original is untouched.
    const after = await prisma.botFlow.findUniqueOrThrow({ where: { id: source.id } });
    assert.deepEqual({ ...after, updatedAt: null }, { ...before, updatedAt: null });

    // A required object left empty is refused, like the import.
    assert.equal((await dup(source.id, { name: 'X', virtualServerId: 2, values: {} })).status, 400);

    // Same virtual server, as bot operator: allowed, ids kept, no import mark (the original has none).
    const same = await dup(source.id, { name: 'Welcome 2', values: { channel1: '5' } }, true);
    assert.equal(same.status, 201, JSON.stringify(same.body));
    const sameData = JSON.parse((await prisma.botFlow.findUniqueOrThrow({ where: { id: same.body.id } })).flowData);
    assert.equal(sameData.imported, undefined);
    assert.match(sameData.nodes.find((n: any) => n.id === 'h').config.url, /\{\{secret\.api\}\}/);
    assert.deepEqual(same.body.missingSecrets, ['api']);

    // A bot operator may not copy to another virtual server, nor copy a flow it cannot reach.
    const denied = await dup(source.id, { name: 'Y', virtualServerId: 2, values: { channel1: '9' } }, true);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'DUPLICATE_ADMIN_ONLY');
    assert.equal((await dup(copy.id, { name: 'Z', values: { channel1: '9' } }, true)).status, 403);

    // An imported, approved original on the same virtual server: the copy keeps the mark, not the approval.
    const imp = await prisma.botFlow.create({ data: { name: 'Imp', serverConfigId: 1, virtualServerId: 1, approvedAt: new Date(), approvedBy: 'testadmin',
      flowData: JSON.stringify({ nodes: [node('t', 'trigger_event', { eventName: 'notifycliententerview' })], edges: [], imported: { id: 'imp', version: '1.2.0', name: 'Imp' } }) } });
    const impCopy = await dup(imp.id, { name: 'Imp 2' });
    assert.equal(impCopy.status, 201);
    const impRow = await prisma.botFlow.findUniqueOrThrow({ where: { id: impCopy.body.id } });
    assert.deepEqual(JSON.parse(impRow.flowData).imported, { id: 'imp', version: '1.2.0', name: 'Imp' });
    assert.equal(impRow.approvedAt, null);
  }, onlyVs1);
});
