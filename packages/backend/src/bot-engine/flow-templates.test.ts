import { test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { flowToTemplate, isReadOnlyCommand, parseFlowTemplate, templateToFlowData, type FlowTestReport } from '@ts6/common';
import { EXCLUSIVE_GROUPS_MAX_PER_RUN, FlowRunner } from './flow-runner.js';
import { normalizeFlowData } from './normalize-flow.js';
import { reallyDeletingNodes } from '../routes/bots.routes.js';

// The built-in templates live in the frontend; their flows are run here through the engine's
// test mode with sample events, so a template that builds a wrong flow fails here.
// Non-literal path: the backend's typecheck must not pull in the frontend's React types.
const templatesUrl = new URL('../../../frontend/src/data/bot-templates.ts', import.meta.url).href;
const { getBotTemplates } = await import(templatesUrl);
const t = (k: string, o?: any) => (o?.returnObjects ? [] : k);
const template = (id: string) => getBotTemplates(t).find((x: any) => x.id === id);

/** A command's answer: rows, or a function of the command's parameters (e.g. servergroupclientlist per sgid). */
type Answers = Record<string, any[] | ((params: any) => any[])>;

function rig(answers: Answers = {}, vars: Record<string, string> = {}) {
  const sent: { command: string; params: any }[] = [];
  const answer = (command: string, params: any) => {
    const a = answers[command];
    return typeof a === 'function' ? a(params) : a ?? (command === 'whoami' ? [{ client_id: '1', client_channel_id: '1' }] : []);
  };
  const client = {
    execute: async (_sid: number, command: string, params?: any) => { sent.push({ command, params }); return answer(command, params); },
    executePost: async (_sid: number, command: string, params?: any) => { sent.push({ command, params }); return answer(command, params); },
  };
  const variables = Object.entries(vars).map(([name, value], i) => ({ id: i + 1, flowId: 1, name, value, scope: 'flow' }));
  const write = async ({ data }: any = {}) => ({ id: 1, startedAt: new Date(), ...data });
  const prisma = {
    botExecution: { create: write, update: write, updateMany: write },
    botExecutionLog: { create: write },
    botVariable: { findFirst: async ({ where }: any) => variables.find((v) => v.name === where.name) ?? null, findMany: async () => variables, create: write, update: write },
    // Every secret exists for the Anti-VPN providers' hosts (a test run never reads its value).
    botSecret: { findMany: async ({ where }: any) => where.name.in.map((name: string) => ({ name, value: 'not-encrypted', allowedHosts: 'vpnapi.io, api.vpndetection.io, proxycheck.io' })) },
  };
  const runner = new FlowRunner(prisma as any, { getBotClient: () => client } as any, { clients: new Set() } as any, () => undefined);
  runner.setVoiceBotManager({ ownIdentityUids: () => new Set(['bot=']) } as any);
  return { runner, sent };
}

/** Builds the template with `cfg`, runs its trigger `triggerLabel` in test mode, returns the writes it would make. */
async function run(id: string, cfg: Record<string, string>, triggerLabel: string, event: Record<string, string>, answers?: Answers, vars?: Record<string, string>) {
  const raw = template(id).flowDataFactory(cfg);
  const flowData = normalizeFlowData(raw);
  const trigger = raw.nodes.find((n: any) => n.label === triggerLabel);
  assert.ok(trigger, `trigger ${triggerLabel} exists`);
  const r = rig(answers, vars);
  const report = await r.runner.test({ id: 1, name: id, serverConfigId: 1, virtualServerId: 1, flowData } as any, trigger.id, 'event', event) as FlowTestReport;
  assert.equal(report.status, 'completed', report.error);
  const writes = report.steps.flatMap((s) => s.effects).filter((e) => e.kind === 'write') as any[];
  // The test promise: what a test run would change is only described, never sent.
  assert.deepEqual(r.sent.filter((c) => !isReadOnlyCommand(c.command.toLowerCase())), [], `${id}: a test run sent a write`);
  return { writes: writes.map((w) => ({ command: w.command, params: w.params })), report, sent: r.sent };
}

/** The same flow run for real (positive control for the test run): the commands actually sent. */
async function runReal(id: string, cfg: Record<string, string>, triggerLabel: string, event: Record<string, string>, answers?: Answers) {
  const raw = template(id).flowDataFactory(cfg);
  const trigger = raw.nodes.find((n: any) => n.label === triggerLabel);
  const r = rig(answers);
  await r.runner.execute({ id: 1, name: id, serverConfigId: 1, virtualServerId: 1, flowData: normalizeFlowData(raw) } as any, trigger.id, 'event', event);
  return r.sent;
}
const moves = (w: any[]) => w.filter((x) => x.command === 'clientmove').map((x) => x.params.cid);

test('Auto Move on Connect: first matching rule wins; other groups, query clients and other arrival channels are left alone', async () => {
  const cfg = { groupIds1: '9', channelId1: '20', groupIds2: '11, 12', channelId2: '21', message: 'Moved.' };
  const join = (groups: string, extra: Record<string, string> = {}) => ({ clid: '3', client_type: '0', client_servergroups: groups, ctid: '1', ...extra });
  const second = await run('auto-move-on-connect', cfg, 'Client Enter', join('56,12'));
  assert.deepEqual(moves(second.writes), ['21']);
  assert.ok(second.writes.some((w) => w.command === 'sendtextmessage' && w.params.msg === 'Moved.' && w.params.target === '3'));
  assert.deepEqual(moves((await run('auto-move-on-connect', cfg, 'Client Enter', join('11,9'))).writes), ['20']);
  assert.deepEqual((await run('auto-move-on-connect', cfg, 'Client Enter', join('56'))).writes, []);
  assert.deepEqual((await run('auto-move-on-connect', cfg, 'Client Enter', join('9', { client_type: '1' }))).writes, []);
  // "1" must not match group 11 (hasGroup is exact).
  assert.deepEqual((await run('auto-move-on-connect', { groupIds1: '1', channelId1: '20' }, 'Client Enter', join('11'))).writes, []);
  const only = { ...cfg, onlyFromChannelId: '1' };
  assert.deepEqual(moves((await run('auto-move-on-connect', only, 'Client Enter', join('9'))).writes), ['20']);
  assert.deepEqual((await run('auto-move-on-connect', only, 'Client Enter', join('9', { ctid: '5' }))).writes, []);
});

test('Group Notify: a watched group pokes the online members of the notify groups, others do nothing', async () => {
  const answers = { servergroupclientlist: [{ cldbid: '70' }], clientlist: [{ clid: '8', client_type: '0', client_database_id: '70', client_nickname: 'Admin' }] };
  const cfg = { watchGroupIds: '9', notifyGroupIds: '6,7', message: '{{event.client_nickname}} is here' };
  const hit = await run('group-notify', cfg, 'Client Enter', { clid: '3', client_type: '0', client_servergroups: '9', client_nickname: 'Vip' }, answers);
  const pokes = hit.writes.filter((w) => w.command === 'clientpoke');
  assert.equal(pokes.length, 2, 'one poke per notify group');
  assert.deepEqual(pokes[0].params, { clid: '8', msg: 'Vip is here' });
  assert.ok(hit.report.steps.some((s) => s.logs.some((l) => l.message.includes('Vip is here'))));
  assert.deepEqual((await run('group-notify', cfg, 'Client Enter', { clid: '3', client_type: '0', client_servergroups: '56' }, answers)).writes, []);
});

test('Scheduled Announcements: rotation sends one message per run in order, "all" sends every line, channel target uses the channel chat', async () => {
  const cfg = { messages: 'One\nTwo\n\nThree', mode: 'rotate', target: 'server', schedule: '0 * * * *' };
  const sentMsgs = async (c: Record<string, string>, vars?: Record<string, string>) =>
    (await run('scheduled-announcements', c, 'Announcement Timer', {}, undefined, vars)).writes.filter((w) => w.command === 'sendtextmessage').map((w) => [w.params.targetmode, w.params.msg]);
  assert.deepEqual(await sentMsgs(cfg), [[3, 'One']], 'first run, no counter yet');
  assert.deepEqual(await sentMsgs(cfg, { announcementIndex: '1' }), [[3, 'Two']]);
  assert.deepEqual(await sentMsgs(cfg, { announcementIndex: '2' }), [[3, 'Three']]);
  assert.deepEqual(await sentMsgs(cfg, { announcementIndex: '3' }), [[3, 'One']], 'wraps around');
  assert.deepEqual(await sentMsgs({ ...cfg, mode: 'all' }), [[3, 'One'], [3, 'Two'], [3, 'Three']]);
  const channel = await run('scheduled-announcements', { ...cfg, mode: 'all', messages: 'Hi', target: 'channel', channelId: '42' }, 'Announcement Timer', {});
  assert.ok(channel.writes.some((w) => w.command === 'clientmove' && w.params.cid === '42'), 'query client goes to the channel');
  assert.ok(channel.writes.some((w) => w.command === 'sendtextmessage' && w.params.targetmode === 2 && w.params.msg === 'Hi'));
  const lines = Array.from({ length: 12 }, (_, i) => `L${i}`).join('\n');
  assert.equal(template('scheduled-announcements').flowDataFactory({ ...cfg, messages: lines }).nodes.filter((n: any) => n.type === 'action_message').length, 10, 'capped at 10');
});

test('Sticky Channel: a sticky member who leaves or joins elsewhere is moved back; others, and arriving in the channel, are not', async () => {
  const cfg = { groupIds: '15', channelId: '30', message: 'Stay here.' };
  const sticky = { clientinfo: [{ client_servergroups: '56,15', client_type: '0' }] };
  const left = await run('sticky-channel', cfg, 'Client Moved', { clid: '3', ctid: '7', cfid: '30', reasonid: '0' }, sticky);
  assert.deepEqual(moves(left.writes), ['30']);
  assert.ok(left.writes.some((w) => w.command === 'sendtextmessage' && w.params.msg === 'Stay here.'));
  // The flow's own move back arrives as another move event - into the channel - and stops there.
  assert.deepEqual((await run('sticky-channel', cfg, 'Client Moved', { clid: '3', ctid: '30', reasonid: '1' }, sticky)).writes, []);
  assert.deepEqual((await run('sticky-channel', cfg, 'Client Moved', { clid: '3', ctid: '7' }, { clientinfo: [{ client_servergroups: '56,150' }] })).writes, []);
  const joined = await run('sticky-channel', cfg, 'Client Enter', { clid: '3', client_type: '0', ctid: '1', client_servergroups: '15' });
  assert.deepEqual(moves(joined.writes), ['30']);
  assert.deepEqual((await run('sticky-channel', cfg, 'Client Enter', { clid: '3', client_type: '0', ctid: '30', client_servergroups: '15' })).writes, []);
});

test('Bad Channel Name: report-only by default; rename and delete only when chosen; edits without a new name are skipped', async () => {
  const ev = { cid: '12', channel_name: 'The NAZI room', invokerid: '4', invokername: 'Bob' };
  const base = { badWords: 'nazi, x\'y', warnMessage: 'Not allowed.' };
  const report = await run('bad-channel-name', base, 'Channel Created', ev);
  assert.deepEqual(report.writes.filter((w) => w.command !== 'sendtextmessage'), [], 'report only: nothing changed');
  assert.ok(report.writes.some((w) => w.command === 'sendtextmessage' && w.params.target === '4' && w.params.msg === 'Not allowed.'));
  assert.ok(report.report.steps.some((s) => s.logs.some((l) => l.message.includes('The NAZI room'))));
  const renamed = await run('bad-channel-name', { ...base, action: 'rename', renameTo: 'Channel {{event.cid}}' }, 'Channel Edited', ev);
  assert.ok(renamed.writes.some((w) => w.command === 'channeledit' && w.params.cid === '12' && w.params.channel_name === 'Channel 12'));
  const deleted = await run('bad-channel-name', { ...base, action: 'delete' }, 'Channel Created', ev);
  assert.ok(deleted.writes.some((w) => w.command === 'channeldelete' && w.params.cid === '12' && w.params.force === 1));
  // A description edit carries no channel_name: no match even for a word inside "undefined".
  assert.deepEqual((await run('bad-channel-name', { badWords: 'fin', action: 'delete' }, 'Channel Edited', { cid: '12', invokerid: '4' })).writes, []);
  assert.deepEqual((await run('bad-channel-name', { ...base, action: 'delete' }, 'Channel Created', { ...ev, channel_name: 'Lounge' })).writes, []);
  // The warning goes last: a query login that named the channel cannot get a private message, and
  // that failure must not stop the log, the action or the pokes (measured live: "invalid client type").
  const order = renamed.report.steps.map((s) => s.label);
  assert.ok(order.indexOf('Rename Channel') < order.indexOf('Warn Creator') && order.indexOf('Log Name') < order.indexOf('Rename Channel'), order.join(' > '));
});

test('the new templates survive export to a template file and import again (every node type is known to the file format)', () => {
  const full: Record<string, Record<string, string>> = {
    'auto-move-on-connect': { groupIds1: '9', channelId1: '20', groupIds2: '11', channelId2: '21', groupIds3: '12', channelId3: '22', onlyFromChannelId: '1', message: 'm' },
    'group-notify': { watchGroupIds: '9', notifyGroupIds: '6,7', message: 'm' },
    'scheduled-announcements': { messages: 'a\nb', mode: 'rotate', target: 'channel', channelId: '42', schedule: '0 * * * *' },
    'sticky-channel': { groupIds: '15', channelId: '30', message: 'm' },
    'bad-channel-name': { badWords: 'x', action: 'rename', renameTo: 'C {{event.cid}}', warnMessage: 'w', notifyGroupIds: '6', notifyMessage: 'n' },
    'mute-mover': { afkChannelId: '10', mutedOnly: 'input', idleThresholdSeconds: '600', exemptGroupIds: '6', exemptChannelIds: '12' },
    'exclusive-groups': { groupIds: '20,21,22', schedule: '*/5 * * * *', checkOnJoin: 'yes' },
    'staff-online': { groupIds: '6,9', channelId: '42', skipAway: 'yes', excludeChannelIds: '12', countInName: 'yes', nameTemplate: 'Staff: {{temp.staffOnline}}', title: 'T', emptyText: 'E' },
    'welcome-message': { message: 'm', ignoreGroupIds: '8', teamGroupIds: '6,7', countExcludeGroupIds: '10,11', countExcludeMusicBots: 'yes' },
    'dynamic-server-name': { nameTemplate: 'S {{temp.onlineCount}}', schedule: '*/5 * * * *', timezone: 'UTC' },
    'inactive-channels': { parentChannelIds: '40,41', inactiveDays: '30', protectedChannelIds: '55', includePermanent: 'yes', mode: 'delete' },
    'inactive-clients': { inactiveDays: '180', exemptGroupIds: '6,7', mode: 'dryRun' },
    'anti-flood': { watch: 'both', hopLimit: '3', hopWindow: '20', chatLimit: '2', chatWindow: '10', action: 'ban', banMinutes: '15', message: 'm', exemptGroupIds: '6,7' },
    'channel-pool': { parentChannelId: '40', nameTemplate: 'Talk {n}', minFree: '2', maxChannels: '8', channelKind: 'permanent', maxClients: '5', removeExtra: 'no' },
  };
  for (const [id, cfg] of Object.entries(full)) {
    const raw = template(id).flowDataFactory(cfg);
    const { template: file } = flowToTemplate(raw, { name: id });
    const check = parseFlowTemplate(JSON.stringify(file));
    assert.ok(check.ok, `${id}: ${!check.ok && check.errors.join('; ')}`);
    const values = Object.fromEntries(file.inputs.map((i) => [i.key, i.default ?? '5']));
    const back = templateToFlowData(check.ok ? check.template : file, values);
    assert.deepEqual([back.missing, back.invalid], [[], []], id);
    assert.equal(normalizeFlowData(back.flowData).nodes.length, raw.nodes.length, id);
    assert.equal(back.flowData.edges.length, raw.edges.length, id);
  }
});

// --- Stage 2: Mute Mover, Exclusive Groups, Staff Online, Dynamic Server Name ---

const voiceClients = [
  { clid: '11', cid: '1', client_type: '0', client_nickname: 'MicOff', client_input_muted: '1', client_output_muted: '0', client_idle_time: '700000', client_servergroups: '56' },
  { clid: '12', cid: '1', client_type: '0', client_nickname: 'Talker', client_input_muted: '0', client_output_muted: '0', client_idle_time: '700000', client_servergroups: '56' },
  { clid: '13', cid: '1', client_type: '0', client_nickname: 'Deaf', client_input_muted: '0', client_output_muted: '1', client_idle_time: '700000', client_servergroups: '56' },
  { clid: '14', cid: '1', client_type: '0', client_nickname: 'JustMuted', client_input_muted: '1', client_output_muted: '0', client_idle_time: '100000', client_servergroups: '56' },
  { clid: '15', cid: '1', client_type: '1', client_nickname: 'query', client_input_muted: '1', client_output_muted: '1', client_idle_time: '9999999', client_servergroups: '2' },
  { clid: '16', cid: '12', client_type: '0', client_nickname: 'InExempt', client_input_muted: '1', client_output_muted: '1', client_idle_time: '700000', client_servergroups: '56' },
];
const moved = (w: any[]) => w.filter((x) => x.command === 'clientmove').map((x) => x.params.clid).sort();

test('Mute Mover: only clients muted the chosen way for long enough are moved; the AFK Mover without the option is unchanged', async () => {
  const cfg = { afkChannelId: '10', idleThresholdSeconds: '600', exemptChannelIds: '12' };
  const asks = { clientlist: voiceClients };
  const any = await run('mute-mover', { ...cfg, mutedOnly: 'any' }, 'Mute Check', {}, asks);
  assert.deepEqual(moved(any.writes), ['11', '13']);
  assert.ok(any.sent.some((c) => c.command === 'clientlist' && '-voice' in c.params), 'mute flags are read');
  assert.deepEqual(moved((await run('mute-mover', { ...cfg, mutedOnly: 'input' }, 'Mute Check', {}, asks)).writes), ['11']);
  assert.deepEqual(moved((await run('mute-mover', { ...cfg, mutedOnly: 'output' }, 'Mute Check', {}, asks)).writes), ['13']);
  const afk = await run('afk-mover', { afkChannelId: '10', idleThresholdSeconds: '600', exemptChannelIds: '12' }, 'AFK Check', {}, asks);
  assert.deepEqual(moved(afk.writes), ['11', '12', '13'], 'AFK Mover: everyone idle, muted or not');
  assert.ok(!afk.sent.some((c) => c.command === 'clientlist' && '-voice' in c.params));
  // An AFK Mover flow saved before the option keeps exactly its normalized shape (approval key unchanged).
  const old = normalizeFlowData(template('afk-mover').flowDataFactory({ afkChannelId: '10', idleThresholdSeconds: '600' }));
  assert.ok(!('mutedOnly' in old.nodes[1].data));
  assert.deepEqual(moved(await runReal('mute-mover', { ...cfg, mutedOnly: 'any' }, 'Mute Check', {}, asks).then((s) => s.map((c) => ({ command: c.command, params: c.params })))), ['11', '13'], 'real run moves the same clients');
});

test('Exclusive Groups: members of several keep the first listed (offline ones too); a joiner is handled from the event alone; at most 100 per run', async () => {
  const members: Record<string, string[]> = { 20: ['1', '2'], 21: ['2', '3'], 22: ['1', '3', '4'] };
  const asks = { servergroupclientlist: (p: any) => (members[p.sgid] ?? []).map((cldbid) => ({ cldbid })) };
  const cfg = { groupIds: '20, 21, 22', schedule: '*/5 * * * *', checkOnJoin: 'yes' };
  const removals = (w: any[]) => w.filter((x) => x.command === 'servergroupdelclient').map((x) => `${x.params.cldbid}-${x.params.sgid}`).sort();
  const all = await run('exclusive-groups', cfg, 'Group Check', {}, asks);
  assert.deepEqual(removals(all.writes), ['1-22', '2-21', '3-22']);
  assert.ok(all.report.steps.some((s) => s.logs.some((l) => l.message.includes('removed group 22 from client 1 (keeps 20)'))));
  // Positive control: run for real, the removals are sent.
  assert.deepEqual(removals((await runReal('exclusive-groups', cfg, 'Group Check', {}, asks))), ['1-22', '2-21', '3-22']);

  const joiner = { client_type: '0', client_database_id: '9', client_servergroups: '56,22,21' };
  const join = await run('exclusive-groups', cfg, 'Client Enter', joiner, asks);
  assert.deepEqual(removals(join.writes), ['9-22']);
  assert.ok(!join.sent.some((c) => c.command === 'servergroupclientlist'), 'no member lists read for a joiner');
  assert.deepEqual((await run('exclusive-groups', cfg, 'Client Enter', { ...joiner, client_servergroups: '56,22' })).writes, [], 'one group only: nothing to do');
  assert.deepEqual((await run('exclusive-groups', cfg, 'Client Enter', { ...joiner, client_servergroups: '20,210' })).writes, [], '210 is not 21');
  assert.equal(template('exclusive-groups').flowDataFactory({ ...cfg, checkOnJoin: 'no' }).nodes.length, 2);

  const many = Array.from({ length: 150 }, (_, i) => String(1000 + i));
  const capped = await run('exclusive-groups', cfg, 'Group Check', {}, { servergroupclientlist: (p: any) => (p.sgid === '22' ? [] : many.map((cldbid) => ({ cldbid }))) });
  assert.equal(capped.writes.length, EXCLUSIVE_GROUPS_MAX_PER_RUN);
  assert.ok(capped.report.steps.some((s) => s.logs.some((l) => l.level === 'warn' && l.message.includes('stopped after 100'))));
  // A single group is a configuration mistake, reported instead of doing nothing silently.
  const one = await rig().runner.test({ id: 1, name: 'x', serverConfigId: 1, virtualServerId: 1, flowData: normalizeFlowData(template('exclusive-groups').flowDataFactory({ groupIds: '20', checkOnJoin: 'no' })) } as any, 'tpl_1', 'event', {});
  assert.match(String(one.error ?? one.steps.map((s) => s.error).join(' ')), /at least two/);
});

test('Staff Online: names of the online team in the description, away and excluded channels left out; empty text when nobody; count in the name on request', async () => {
  const clients = [
    { clid: '1', cid: '1', client_type: '0', client_nickname: 'Zed', client_servergroups: '6', client_away: '0' },
    { clid: '2', cid: '1', client_type: '0', client_nickname: 'anna', client_servergroups: '56,9', client_away: '0' },
    { clid: '3', cid: '1', client_type: '0', client_nickname: 'Sleepy', client_servergroups: '6', client_away: '1' },
    { clid: '4', cid: '12', client_type: '0', client_nickname: 'Parked', client_servergroups: '9', client_away: '0' },
    { clid: '5', cid: '1', client_type: '0', client_nickname: 'Guest', client_servergroups: '56', client_away: '0' },
    { clid: '6', cid: '1', client_type: '1', client_nickname: 'query', client_servergroups: '6', client_away: '0' },
  ];
  const cfg = { groupIds: '6,9', channelId: '42', skipAway: 'yes', excludeChannelIds: '12', title: 'Team', emptyText: 'Nobody here.' };
  const desc = (w: any[]) => w.filter((x) => x.command === 'channeledit' && 'channel_description' in x.params).map((x) => x.params.channel_description);
  const on = await run('staff-online', cfg, 'Every Minute', {}, { clientlist: clients });
  assert.deepEqual(desc(on.writes), ['[b]Team (2)[/b]\nanna\nZed']);
  assert.ok(on.sent.some((c) => c.command === 'clientlist' && '-away' in c.params));
  assert.deepEqual(desc((await run('staff-online', { ...cfg, skipAway: 'no' }, 'Every Minute', {}, { clientlist: clients })).writes), ['[b]Team (3)[/b]\nanna\nSleepy\nZed']);
  assert.deepEqual(desc((await run('staff-online', cfg, 'Every Minute', {}, { clientlist: clients.slice(4) })).writes), ['[b]Team[/b]\nNobody here.']);
  const named = await run('staff-online', { ...cfg, countInName: 'yes', nameTemplate: '[cspacer]Team: {{temp.staffOnline}}' }, 'Every Minute', {}, { clientlist: clients });
  assert.ok(named.writes.some((x) => x.command === 'channeledit' && x.params.channel_name === '[cspacer]Team: 2' && x.params.cid === '42'));
});

test('Welcome Message: excluded groups and the own music bots are left out of onlineCount, not of teamOnline; without the new fields everyone counts as before', async () => {
  const clients = [
    { clid: '3', client_type: '0', client_servergroups: '56', client_unique_identifier: 'joiner=' },
    { clid: '4', client_type: '0', client_servergroups: '56,10', client_unique_identifier: 'hidden=' },
    { clid: '5', client_type: '0', client_servergroups: '56', client_unique_identifier: 'bot=' },
    { clid: '6', client_type: '1', client_servergroups: '2', client_unique_identifier: 'serveradmin' },
  ];
  const event = { clid: '3', client_type: '0', client_servergroups: '56', client_unique_identifier: 'joiner=', client_database_id: '9' };
  const cfg = { teamGroupIds: '10', message: '{{temp.onlineCount}}/{{temp.teamOnline}}' };
  const welcome = (extra: Record<string, string>) => run('welcome-message', { ...cfg, ...extra }, 'Client Enter', event, { clientlist: clients });
  const text = async (extra: Record<string, string>) => (await welcome(extra)).writes.map((w) => w.params.msg);

  assert.deepEqual(await text({}), ['3/1']);
  assert.deepEqual(await text({ countExcludeGroupIds: '10, 11' }), ['2/1']);
  assert.deepEqual(await text({ countExcludeGroupIds: '1' }), ['3/1'], 'group 1 is not group 10');
  assert.deepEqual(await text({ countExcludeMusicBots: 'yes' }), ['2/1']);
  assert.deepEqual(await text({ countExcludeGroupIds: '10', countExcludeMusicBots: 'yes' }), ['1/1']);
  assert.ok((await welcome({ countExcludeMusicBots: 'yes' })).sent.some((c) => c.command === 'clientlist' && '-uid' in c.params));

  // A flow saved before the options keeps exactly its normalized shape (approval key unchanged).
  const node = normalizeFlowData(template('welcome-message').flowDataFactory(cfg)).nodes.find((n: any) => n.data.label === 'Get Online Count')!;
  assert.ok(!('excludeGroupIds' in node.data) && !('excludeOwnMusicBots' in node.data));
});

test('Dynamic Server Name: only the name, only when it differs, cut to 64 characters', async () => {
  const humans = [{ clid: '1', client_type: '0' }, { clid: '2', client_type: '0' }, { clid: '3', client_type: '1' }];
  const named = (current: string, nameTemplate = 'My Server | {{temp.onlineCount}} online') =>
    run('dynamic-server-name', { nameTemplate, schedule: '*/5 * * * *' }, 'Name Timer', {}, { clientlist: humans, serverinfo: [{ virtualserver_name: current }] });
  const changed = await named('Old name');
  assert.deepEqual(changed.writes, [{ command: 'serveredit', params: { virtualserver_name: 'My Server | 2 online' } }]);
  assert.deepEqual((await named('My Server | 2 online')).writes, [], 'unchanged: nothing written, so a flow on "server edited" cannot loop');
  const long = await named('Old', `${'Ä'.repeat(62)}🎉🎉🎉`);
  const written = long.writes[0].params.virtualserver_name;
  assert.equal([...written].length, 64);
  assert.ok(written.endsWith('🎉🎉'), 'an emoji is not cut in half');
  assert.deepEqual((await named('Old', '   ')).writes, [], 'empty name: nothing changed');
});

// --- Stage 3: Inactive Channel Cleaner, Inactive Client Cleaner ---

const DAY = 86400;
const logged = (report: FlowTestReport, text: string) => report.steps.some((s) => s.logs.some((l) => l.message.includes(text)));

test('Inactive Channels: only due sub-channels of the parents; dry run by default; permanent only on request; protected, nested, temporary and busy ones stay', async () => {
  const ch = (cid: string, pid: string, emptyDays: number, flags: 'semi' | 'perm' | 'temp' = 'semi') => ({
    cid, pid, channel_name: `C${cid}`, seconds_empty: emptyDays < 0 ? '-1' : String(emptyDays * DAY),
    channel_flag_permanent: flags === 'perm' ? '1' : '0', channel_flag_semi_permanent: flags === 'semi' ? '1' : '0',
  });
  const channels = [
    ch('50', '40', 40), ch('51', '40', 10), ch('52', '40', 40, 'perm'), ch('53', '40', 40, 'temp'), ch('54', '40', -1),
    ch('55', '40', 40), ch('56', '40', 40), ch('57', '56', 40), ch('58', '41', 40),
  ];
  const asks = { channellist: channels, serverinfo: [{ virtualserver_uptime: String(100 * DAY) }] };
  const cfg = { parentChannelIds: '40', inactiveDays: '30', protectedChannelIds: '55' };
  const deletes = (w: any[]) => w.filter((x) => x.command === 'channeldelete').map((x) => x.params.cid).sort();

  const dry = await run('inactive-channels', cfg, 'Every Hour', {}, asks);
  assert.deepEqual(dry.writes, [], 'dry run: nothing deleted');
  assert.ok(logged(dry.report, 'would delete channel 50 "C50", unused for 40 days'));
  const real = await run('inactive-channels', { ...cfg, mode: 'delete' }, 'Every Hour', {}, asks);
  assert.deepEqual(deletes(real.writes), ['50']);
  assert.deepEqual(real.writes.find((w) => w.command === 'channeldelete')?.params, { cid: '50', force: 0 }, 'refused by TeamSpeak if someone joined meanwhile');
  assert.deepEqual(deletes((await run('inactive-channels', { ...cfg, mode: 'delete', includePermanent: 'yes' }, 'Every Hour', {}, asks)).writes), ['50', '52']);
  // Positive control: run for real, the dry run sends no write and the delete mode does.
  assert.deepEqual((await runReal('inactive-channels', cfg, 'Every Hour', {}, asks)).filter((c) => !isReadOnlyCommand(c.command)), []);
  assert.deepEqual(deletes(await runReal('inactive-channels', { ...cfg, mode: 'delete' }, 'Every Hour', {}, asks)), ['50']);

  // After a server restart every empty channel shows "empty since the start": the stored older last use wins.
  const now = Math.floor(Date.now() / 1000);
  const restart = { channellist: [ch('60', '40', 2), ch('61', '40', 1), ch('62', '40', 1)], serverinfo: [{ virtualserver_uptime: String(2 * DAY) }] };
  const stored = { inactiveChannels_tpl_2: JSON.stringify({ 60: now - 45 * DAY, 61: now - 45 * DAY }) };
  const after = await run('inactive-channels', { ...cfg, mode: 'delete' }, 'Every Hour', {}, restart, stored);
  // 61 was stored old too, but was really used one day ago (a leave after the start): that counts.
  assert.deepEqual(deletes(after.writes), ['60']);
  const kept = JSON.parse(after.report.variables.find((v) => v.name === 'inactiveChannels_tpl_2')!.after);
  assert.equal(kept[60], now - 45 * DAY);
  assert.ok(Math.abs(kept[62] - (now - DAY)) < 5);
  assert.deepEqual((await run('inactive-channels', { ...cfg, mode: 'delete' }, 'Every Hour', {}, restart)).writes, [], 'nothing stored yet: "since the start" is all it knows');

  const many = Array.from({ length: 60 }, (_, i) => ch(String(100 + i), '40', 40));
  const capped = await run('inactive-channels', { ...cfg, mode: 'delete' }, 'Every Hour', {}, { ...asks, channellist: many });
  assert.equal(capped.writes.length, 50);
  assert.ok(logged(capped.report, '60 channels are due, only 50 per run'));
});

test('Inactive Clients: old offline entries only, never exempt groups, online clients or serveradmin; dry run by default; 50 per run; pages through clientdblist', async () => {
  const now = Math.floor(Date.now() / 1000);
  const row = (cldbid: string, daysAgo: number, uid = `u${cldbid}`) => ({ cldbid, client_nickname: `N${cldbid}`, client_unique_identifier: uid, client_lastconnected: daysAgo < 0 ? '0' : String(now - daysAgo * DAY) });
  const db = [row('1', 400, 'serveradmin'), row('2', 400), row('3', 400), row('4', 20), row('5', 400), row('6', -1)];
  const pages = (rows: any[]) => (p: any) => {
    if (p.start > 0 && p.start >= rows.length) throw new Error('database empty result set');
    return rows.slice(p.start, p.start + p.duration);
  };
  const asks = { clientdblist: pages(db), servergroupclientlist: (p: any) => (p.sgid === '6' ? [{ cldbid: '2' }] : []), clientlist: [{ clid: '9', client_database_id: '3' }] };
  const cfg = { inactiveDays: '180', exemptGroupIds: '6' };
  const deletes = (w: any[]) => w.filter((x) => x.command === 'clientdbdelete').map((x) => x.params.cldbid);

  const dry = await run('inactive-clients', cfg, 'Daily 04:00', {}, asks);
  assert.deepEqual(dry.writes, []);
  assert.ok(logged(dry.report, 'would delete client 5 "N5"'));
  assert.deepEqual(deletes((await run('inactive-clients', { ...cfg, mode: 'delete' }, 'Daily 04:00', {}, asks)).writes), ['5']);
  assert.deepEqual(deletes(await runReal('inactive-clients', { ...cfg, mode: 'delete' }, 'Daily 04:00', {}, asks)), ['5'], 'real run deletes');
  assert.deepEqual((await runReal('inactive-clients', cfg, 'Daily 04:00', {}, asks)).filter((c) => !isReadOnlyCommand(c.command)), [], 'real dry run deletes nothing');

  // 200 recent entries on the first page, an old one on the second: the second page is read.
  const paged = [...Array.from({ length: 200 }, (_, i) => row(String(1000 + i), 1)), row('7', 400)];
  const second = await run('inactive-clients', { ...cfg, mode: 'delete' }, 'Daily 04:00', {}, { ...asks, clientdblist: pages(paged) });
  assert.deepEqual(deletes(second.writes), ['7']);
  // Exactly 200 rows: the next page answers "empty result set", which ends the list instead of failing.
  const exact = await run('inactive-clients', { ...cfg, mode: 'delete' }, 'Daily 04:00', {}, { ...asks, clientdblist: pages(paged.slice(0, 200)) });
  assert.deepEqual(exact.writes, []);

  const old = Array.from({ length: 300 }, (_, i) => row(String(2000 + i), 400));
  const capped = await run('inactive-clients', { ...cfg, mode: 'delete' }, 'Daily 04:00', {}, { ...asks, clientdblist: pages(old) });
  assert.equal(capped.writes.length, 50);
  assert.equal(capped.sent.filter((c) => c.command === 'clientdblist').length, 1, 'stops reading once more than 50 are found');
  assert.ok(logged(capped.report, 'only 50 per run'));
});

test('a flow that really deletes is recognised (editor and engine format); dry run, the default, is not', () => {
  const editor = (cfg: Record<string, string>) => template('inactive-clients').flowDataFactory({ inactiveDays: '180', exemptGroupIds: '6', ...cfg });
  assert.deepEqual(reallyDeletingNodes(editor({})), []);
  assert.deepEqual(reallyDeletingNodes(editor({ mode: 'delete' })), ['tpl_2']);
  assert.deepEqual(reallyDeletingNodes(normalizeFlowData(editor({ mode: 'delete' }))), ['tpl_2']);
  assert.deepEqual(reallyDeletingNodes(normalizeFlowData(editor({}))), []);
  // A node without the setting (dragged from the palette) is a dry run too.
  assert.equal((normalizeFlowData({ nodes: [{ id: 'a', type: 'action_inactiveChannels', config: {} }], edges: [] }).nodes[0].data as any).dryRun, true);
  assert.deepEqual(reallyDeletingNodes({ nodes: [{ id: 'a', type: 'action_inactiveChannels', config: { dryRun: 'false' } }] }), ['a']);
});

// --- Stage 4: Auto Channel Pool ---

test('Channel Pool: lowest free number is created in order; extra empty ones go, highest first; busy, foreign and full pools are respected', async () => {
  const room = (cid: string, name: string, clients = 0, pid = '40') => ({ cid, pid, channel_name: name, total_clients: String(clients) });
  const cfg = { parentChannelId: '40', nameTemplate: 'Room {n}', minFree: '1', maxChannels: '5' };
  const pool = async (channels: any[], c: Record<string, string> = {}) => (await run('channel-pool', { ...cfg, ...c }, 'Every Minute', {}, { channellist: channels })).writes;
  const created = (w: any[]) => w.filter((x) => x.command === 'channelcreate').map((x) => x.params);
  const removed = (w: any[]) => w.filter((x) => x.command === 'channeldelete').map((x) => x.params.cid);

  assert.deepEqual(created(await pool([])), [{ channel_name: 'Room 1', cpid: '40', channel_flag_semi_permanent: '1', channel_order: '0' }]);
  // 1 and 3 busy: 2 is the lowest free number and goes after 1.
  assert.deepEqual(created(await pool([room('51', 'Room 1', 2), room('53', 'Room 3', 1)])), [{ channel_name: 'Room 2', cpid: '40', channel_flag_semi_permanent: '1', channel_order: '51' }]);
  // One free already: nothing to do. Foreign names, leading zeros and other parents are not part of the pool.
  assert.deepEqual(await pool([room('51', 'Room 1', 1), room('52', 'Room 2'), room('60', 'Lobby'), room('61', 'Room 07'), room('62', 'Room 3', 0, '41')]), []);
  // Three empty, one busy: keep one free, remove 3 and 2 (highest first), force 0.
  const extra = await pool([room('51', 'Room 1'), room('52', 'Room 2'), room('53', 'Room 3'), room('54', 'Room 4', 3)]);
  assert.deepEqual(removed(extra), ['53', '52']);
  assert.ok(extra.every((w) => w.command !== 'channeldelete' || w.params.force === 0));
  assert.deepEqual(await pool([room('51', 'Room 1'), room('52', 'Room 2')], { removeExtra: 'no' }), [], 'removing switched off');
  // Full: two allowed, both busy - nothing created, a warning instead.
  const full = await run('channel-pool', { ...cfg, maxChannels: '2' }, 'Every Minute', {}, { channellist: [room('51', 'Room 1', 1), room('52', 'Room 2', 1)] });
  assert.deepEqual(full.writes, []);
  assert.ok(full.report.steps.some((s) => s.logs.some((l) => l.level === 'warn' && l.message.includes('all 2 channels are in use'))));
  // Options: permanent, client limit.
  assert.deepEqual(created(await pool([], { channelKind: 'permanent', maxClients: '5' })), [{ channel_name: 'Room 1', cpid: '40', channel_flag_permanent: '1', channel_order: '0', channel_maxclients: '5', channel_flag_maxclients_unlimited: '0' }]);
  // Every trigger reaches the pool node.
  for (const trigger of ['Client Enter', 'Client Moved', 'Client Left']) assert.equal(created((await run('channel-pool', cfg, trigger, { clid: '3' }, { channellist: [] })).writes).length, 1, trigger);
});

test('Channel Pool: several at once in a real run, each after the previous; the flow\'s own query client does not make a channel busy; bad names are reported', async () => {
  let next = 70;
  const sent = await runReal('channel-pool', { parentChannelId: '40', nameTemplate: 'Talk {n}', minFree: '3', maxChannels: '10' }, 'Every Minute', {}, {
    channellist: [], channelcreate: () => [{ cid: String(next++) }],
  });
  assert.deepEqual(sent.filter((c) => c.command === 'channelcreate').map((c) => [c.params.channel_name, c.params.channel_order]), [['Talk 1', '0'], ['Talk 2', '70'], ['Talk 3', '71']]);
  // The query client sits in Talk 1 (total_clients 1): it still counts as free.
  const own = await runReal('channel-pool', { parentChannelId: '40', nameTemplate: 'Talk {n}', minFree: '1', maxChannels: '10' }, 'Every Minute', {}, {
    whoami: [{ client_id: '1', client_channel_id: '51' }], channellist: [{ cid: '51', pid: '40', channel_name: 'Talk 1', total_clients: '1' }],
  });
  assert.ok(!own.some((c) => c.command === 'channelcreate'));

  const fail = async (nameTemplate: string) => {
    const r = await rig({ channellist: [] }).runner.test({ id: 1, name: 'x', serverConfigId: 1, virtualServerId: 1, flowData: normalizeFlowData(template('channel-pool').flowDataFactory({ parentChannelId: '40', nameTemplate, maxChannels: '50' })) } as any, 'tpl_2', 'event', {});
    return String(r.error ?? r.steps.map((s) => s.error).join(' '));
  };
  assert.match(await fail('Talk'), /needs \{n\} exactly once/);
  assert.match(await fail('A really long channel name for the pool {n}'), /longer than TeamSpeak's 40 characters/);
});

// --- Stage 5: Anti-Flood ---

test('Anti-Flood: the run over the limit is acted on (hopping by clid, server chat by sender); others, exempt and query clients are left alone', async () => {
  const flood = (cfg: Record<string, string>, info: any[] = [{ client_type: '0', client_servergroups: '56', client_nickname: 'Spam', client_unique_identifier: 'u1' }]) => {
    const raw = template('anti-flood').flowDataFactory(cfg);
    const r = rig({ clientinfo: info });
    const flow = { id: 1, name: 'anti-flood', serverConfigId: 1, virtualServerId: 1, flowData: normalizeFlowData(raw) } as any;
    const id = (label: string) => raw.nodes.find((n: any) => n.label === label).id;
    const writes = () => r.sent.filter((c) => !isReadOnlyCommand(c.command)).map((c) => [c.command, c.params]);
    return { raw, r, flow, id, writes, fire: (label: string, event: Record<string, string>) => r.runner.execute(flow, id(label), 'event', event) };
  };
  const base = { watch: 'both', hopLimit: '3', hopWindow: '20', chatLimit: '2', chatWindow: '10', action: 'warn', message: 'Slow down', exemptGroupIds: '6' };
  const hop = { clid: '7', reasonid: '0', ctid: '2' };

  const a = flood(base);
  for (let i = 0; i < 3; i++) await a.fire('Client Moved', hop);
  assert.deepEqual(a.writes(), [], 'three switches are allowed');
  await a.fire('Client Moved', { ...hop, reasonid: '1' }); // moved by someone else: not counted
  assert.deepEqual(a.writes(), []);
  await a.fire('Client Moved', hop);
  assert.deepEqual(a.writes(), [['clientpoke', { clid: '7', msg: 'Slow down' }]], 'the fourth one in the window is warned');
  await a.fire('Client Moved', { ...hop, clid: '8' });
  assert.equal(a.writes().length, 1, 'another client has its own count');

  const chat = { targetmode: '3', invokerid: '9', invokeruid: 'uid9', msg: 'x' };
  const b = flood({ ...base, action: 'kick' });
  for (let i = 0; i < 2; i++) await b.fire('Text Message', chat);
  await b.fire('Text Message', { ...chat, targetmode: '2' }); // channel chat: not counted
  await b.fire('Text Message', chat);
  assert.deepEqual(b.writes(), [['clientkick', { clid: '9', reasonid: '5', reasonmsg: 'Slow down' }]]);

  const c = flood({ ...base, action: 'ban', banMinutes: '15' });
  for (let i = 0; i < 3; i++) await c.fire('Text Message', chat);
  assert.deepEqual(c.writes(), [['banclient', { clid: '9', time: '900', banreason: 'Slow down' }]]);

  for (const info of [[{ client_type: '0', client_servergroups: '56,6' }], [{ client_type: '1', client_servergroups: '2' }]]) {
    const d = flood(base, info);
    for (let i = 0; i < 4; i++) await d.fire('Client Moved', hop);
    assert.deepEqual(d.writes(), [], `left alone: ${JSON.stringify(info)}`);
  }

  // A test run over the limit (forced) only describes the action and logs who it would be.
  const e = flood(base);
  const report = await e.r.runner.test(e.flow, e.id('Client Moved'), 'event', hop, undefined, new Map([[e.id('Hopping Within Limit?'), false]]));
  assert.deepEqual(report.steps.flatMap((s) => s.effects).filter((x: any) => x.kind === 'write').map((x: any) => x.command), ['clientpoke']);
  assert.ok(report.steps.some((s) => s.logs.some((l) => l.message === 'Anti-Flood (hopping): Spam (u1) went over 3 in 20 s')));
  assert.deepEqual(e.writes(), []);

  // Only what is watched is built.
  const labels = (watch: string) => template('anti-flood').flowDataFactory({ ...base, watch }).nodes.filter((n: any) => n.type.startsWith('trigger')).map((n: any) => n.label);
  assert.deepEqual(labels('both'), ['Client Moved', 'Text Message']);
  assert.deepEqual(labels('hopping'), ['Client Moved']);
  assert.deepEqual(labels('chat'), ['Text Message']);
});

test('Webhook -> Server Message reaches the server chat, also as a flow saved with the old targetMode "3"', async () => {
  const raw = template('webhook-server-message').flowDataFactory({ path: 'p', secret: 's' });
  const mode = (r: any) => (normalizeFlowData(r).nodes[1].data as any).targetMode;
  assert.equal(mode(raw), 3);
  raw.nodes[1].config.targetMode = '3';
  assert.equal(mode(raw), 3);
  for (const [written, n] of [['client', 1], ['channel', 2], ['server', 3], ['1', 1], ['2', 2], [undefined, 1], ['bogus', 1]] as const) {
    raw.nodes[1].config.targetMode = written;
    assert.equal(mode(raw), n, String(written));
  }
});

test('Anti-VPN: each provider kicks on its VPN/Tor answer, lets a clean one in, and logs an unexpected answer instead of kicking', async (t) => {
  // The test responses stand in for the providers; only their names are looked up.
  t.mock.method(dns.promises, 'lookup', async () => [{ address: '93.184.215.14', family: 4 }]);
  const join = { clid: '3', client_type: '0', client_nickname: 'Joe' };
  const answers = { clientinfo: [{ connection_client_ip: '45.83.91.1' }] };
  // The provider's answer as the HTTP node's test response; the run's writes and logs come back.
  const check = async (cfg: Record<string, string>, body: string | null) => {
    const raw = template('anti-vpn').flowDataFactory(cfg);
    const http = raw.nodes.find((n: any) => n.type === 'action_httpRequest');
    http.testResponse = body === null ? { kind: 'httpError', status: 429 } : { kind: 'success', status: 200, body };
    const trigger = raw.nodes.find((n: any) => n.label === 'Client Enter');
    const report = await rig(answers).runner.test({ id: 1, name: 'anti-vpn', serverConfigId: 1, virtualServerId: 1, flowData: normalizeFlowData(raw) } as any, trigger.id, 'event', join) as FlowTestReport;
    const effects = report.steps.flatMap((s) => s.effects);
    return {
      kicked: effects.some((e: any) => e.kind === 'write' && e.command === 'clientkick'),
      warned: report.steps.some((s) => s.logs.some((l) => l.level === 'warn' && l.message.includes('unexpected answer'))),
      url: (effects.find((e: any) => e.kind === 'http') as any)?.url as string,
      raw,
    };
  };
  // Real answer shapes, measured 2026-12-19 (45.83.91.1 = VPN, 185.220.101.1 = Tor exit, 8.8.8.8 = clean).
  const cases: [string, string, string, string][] = [
    ['vpnapi', '{"ip":"45.83.91.1","security":{"vpn":true,"proxy":false,"tor":false,"relay":false}}', '{"security":{"vpn":false,"proxy":false,"tor":true,"relay":false}}', '{"security":{"vpn":false,"proxy":false,"tor":false,"relay":false}}'],
    ['vpndetection', '{"ip":"45.83.91.1","is_vpn":true,"is_tor":false,"relay":{},"tor":{}}', '{"is_vpn":false,"is_tor":true}', '{"is_vpn":false,"is_tor":false}'],
    ['proxycheck', '{"status":"ok","address":"45.83.91.1","detections":{"proxy":false,"vpn":true,"tor":false}}', '{"status":"ok","detections":{"proxy":true,"vpn":false,"tor":true}}', '{"status":"ok","detections":{"proxy":false,"vpn":false,"tor":false}}'],
  ];
  for (const [provider, vpn, tor, clean] of cases) {
    const v = await check({ provider }, vpn);
    assert.equal(v.kicked, true, `${provider}: VPN kicked`);
    assert.ok(v.url.includes('45.83.91.1'), `${provider}: the client's IP is in the address`);
    assert.equal((await check({ provider }, tor)).kicked, true, `${provider}: Tor kicked`);
    const c = await check({ provider }, clean);
    assert.deepEqual([c.kicked, c.warned], [false, false], `${provider}: clean let in quietly`);
    // A 200 without the provider's field (another format, an error text) and an HTTP error both let the client in.
    const odd = await check({ provider }, '{"error":"quota used"}');
    assert.deepEqual([odd.kicked, odd.warned], [false, true], `${provider}: unexpected answer let in with a warning`);
    assert.equal((await check({ provider }, 'not json')).kicked, false);
    assert.equal((await check({ provider }, null)).kicked, false, `${provider}: HTTP error lets in`);
  }
  // The key: from a vault secret, where each provider's docs put it; none without a secret.
  assert.equal((await check({ provider: 'vpnapi', apiSecret: ' my-key ' }, null)).url, 'https://vpnapi.io/api/45.83.91.1?key=***');
  assert.equal((await check({ provider: 'proxycheck', apiSecret: 'k' }, null)).url, 'https://proxycheck.io/v3/45.83.91.1?short=1&tag=0&key=***');
  const det = (await check({ provider: 'vpndetection', apiSecret: 'k' }, null)).raw.nodes.find((n: any) => n.type === 'action_httpRequest').config;
  assert.deepEqual([det.url, det.headers], ['https://api.vpndetection.io/{{temp.clientInfo.0.connection_client_ip}}', { 'X-Api-Key': '{{secret.k}}' }]);
  assert.equal((await check({ provider: 'vpndetection' }, null)).raw.nodes.find((n: any) => n.type === 'action_httpRequest').config.headers, undefined);
  // Custom provider: own address and condition, no answer check; a flow saved before the choice rebuilds as one with the old condition.
  const custom = { provider: 'custom', apiUrl: 'https://example.com/{{ip}}', condition: 'temp.vpn.bad == true' };
  assert.equal((await check(custom, '{"bad":true}')).kicked, true);
  assert.deepEqual(Object.values(await check(custom, '{"bad":false}')).slice(0, 2), [false, false]);
  const legacy = template('anti-vpn').migrateConfig({ apiUrl: 'https://vpnapi.io/api/{{ip}}?key=abc', action: 'ban' });
  assert.equal(legacy.provider, 'custom');
  const old = await check(legacy, '{"security":{"vpn":false,"proxy":true}}');
  assert.ok(old.url.startsWith('https://vpnapi.io/api/45.83.91.1?key=abc'));
  assert.equal(old.raw.nodes.some((n: any) => n.type === 'action_ban'), true);
  assert.equal(template('anti-vpn').migrateConfig({ provider: 'proxycheck' }).provider, 'proxycheck');
  // The expression parser compares strictly: a JSON true is not 1 (the old Placeholder Reference example).
  assert.equal((await check({ ...custom, condition: 'temp.vpn.bad == 1' }, '{"bad":true}')).kicked, false);
});
