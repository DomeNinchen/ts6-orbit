import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { TelegramChat, type ChatContext } from './chat.js';
import { TelegramActions, TelegramActionError, type ActingUser } from './actions.js';
import { TelegramBot, type TelegramCaller } from './bot.js';
import { TelegramLinkCodes } from './link-codes.js';
import { textsFor } from './texts.js';
import { flushChangeLog } from '../utils/change-log.js';
import { loadRoleTable } from '../utils/role-table.js';

// Stage 2 of issue #506: every action through the bot runs the web's checks (role permission,
// server access, protected groups), asks before kick/move/group, and is logged "via Telegram".

// --- A TeamSpeak server stand-in: one virtual server (sid 1) on connection 1 -----------------------

const LOBBY = 10, AFK = 11;
const ADMIN_GROUP = 6, MEMBER_GROUP = 7, PROTECTED_GROUP = 9;

function fakeTs() {
  const clients = [
    { clid: 5, client_unique_identifier: 'uidAlice=', client_database_id: 50, client_nickname: 'Alice', cid: LOBBY, client_type: 0, client_servergroups: String(MEMBER_GROUP) },
    { clid: 6, client_unique_identifier: 'uidBoss=', client_database_id: 60, client_nickname: 'Boss', cid: LOBBY, client_type: 0, client_servergroups: String(PROTECTED_GROUP) },
    { clid: 7, client_unique_identifier: 'uidQuery=', client_database_id: 1, client_nickname: 'serveradmin', cid: LOBBY, client_type: 1, client_servergroups: '2' },
  ];
  const commands: { sid: number; cmd: string; params: any }[] = [];
  let failNext: string | null = null;
  const client: any = {
    execute: async (sid: number, cmd: string, params: any = {}) => {
      if (sid === 0 && cmd === 'serverlist') return [{ virtualserver_id: 1, virtualserver_status: 'online', virtualserver_name: 'Main' }, { virtualserver_id: 2, virtualserver_status: 'online', virtualserver_name: 'Other' }];
      if (cmd === 'clientlist') return clients.map((c) => ({ ...c }));
      if (cmd === 'channellist') return [{ cid: LOBBY, channel_name: 'Lobby' }, { cid: AFK, channel_name: 'AFK' }];
      if (cmd === 'servergrouplist') return [
        { sgid: 2, name: 'Query', type: 2 }, { sgid: ADMIN_GROUP, name: 'Server Admin', type: 1 },
        { sgid: MEMBER_GROUP, name: 'Member', type: 1 }, { sgid: PROTECTED_GROUP, name: 'Owner', type: 1 },
      ];
      commands.push({ sid, cmd, params });
      if (failNext) { const m = failNext; failNext = null; throw new Error(m); }
      return [];
    },
  };
  return { client, clients, commands, failWith: (m: string) => { failNext = m; } };
}

function fakeDb(opts: { access?: Record<number, { all: boolean; sids: number[] }>; protectedSgids?: number[]; overrides?: Record<string, string[]> } = {}) {
  const changes: any[] = [];
  const linkUpdates: any[] = [];
  const prisma: any = {
    tsServerConfig: { findMany: async () => [{ id: 1, name: 'Home' }] },
    userServerAccess: {
      findUnique: async ({ where }: any) => {
        const a = opts.access?.[where.userId_serverConfigId.userId];
        return a && where.userId_serverConfigId.serverConfigId === 1 ? { allVirtualServers: a.all, virtualServers: a.sids.map((sid) => ({ sid })) } : null;
      },
    },
    protectedServerGroup: { findMany: async () => (opts.protectedSgids ?? []).map((sgid) => ({ sgid })) },
    telegramLink: { update: async (q: any) => { linkUpdates.push(q); } },
    uiChangeLog: { createMany: async ({ data }: any) => { changes.push(...data); } },
    rolePermissionOverride: { findMany: async () => Object.entries(opts.overrides ?? {}).map(([role, p]) => ({ role, permissions: JSON.stringify(p) })) },
    customRole: { findMany: async () => [] },
  };
  return { prisma, changes, linkUpdates };
}

function fakeCaller() {
  const calls: { method: string; params: any }[] = [];
  const caller: TelegramCaller = { call: async (method: string, params: any = {}) => { calls.push({ method, params }); return true as any; } };
  const last = () => calls[calls.length - 1].params;
  const buttons = () => (last().reply_markup?.inline_keyboard ?? []).flat() as { text: string; callback_data: string }[];
  return { caller, calls, last, buttons };
}

const ADMIN: ActingUser = { id: 1, username: 'boss', role: 'admin' };
const SADMIN: ActingUser = { id: 4, username: 'sadmin', role: 'server-admin' };
const MOD: ActingUser = { id: 5, username: 'mod', role: 'moderator' };
const VIEWER: ActingUser = { id: 2, username: 'watcher', role: 'viewer' };

// The moderator gets telegram.use from the admin (as in the role editor), nothing else changes.
const MOD_WITH_TELEGRAM = ['server.view', 'groups.view', 'clients.message', 'clients.move', 'clients.kick', 'clients.ban', 'bans.view', 'complaints.manage', 'telegram.use'];

async function setup(opts: Parameters<typeof fakeDb>[0] = {}) {
  await flushChangeLog(fakeDb().prisma); // the change-log buffer is per process: drop earlier tests' rows
  const db = fakeDb(opts);
  await loadRoleTable(db.prisma);
  const ts = fakeTs();
  const pool: any = { tryGetClient: (id: number) => (id === 1 ? ts.client : null) };
  const actions = new TelegramActions(db.prisma, pool);
  const chat = new TelegramChat(db.prisma, actions);
  return { ...db, ts, actions, chat };
}

function ctx(tg: ReturnType<typeof fakeCaller>, user: ActingUser, messageId?: number): ChatContext {
  return { api: tg.caller, chatId: 900 + user.id, messageId, user, linkId: 1, selected: { configId: 1, sid: 1 }, t: textsFor('en') };
}

afterEach(async () => { await loadRoleTable(fakeDb().prisma); }); // back to the default roles

// --- actions: the checks ----------------------------------------------------------------------------

test('a role without telegram.use is refused every action', async () => {
  const { actions, ts } = await setup({ access: { 2: { all: true, sids: [] } } });
  await assert.rejects(actions.online(VIEWER, 1, 1), (e: any) => e instanceof TelegramActionError && e.code === 'permission');
  await assert.rejects(actions.kick(VIEWER, 1, 1, 5, 'uidAlice='), (e: any) => e.code === 'permission');
  assert.equal(ts.commands.length, 0);
});

test('each action needs its own permission', async () => {
  const { actions, ts } = await setup({ overrides: { moderator: MOD_WITH_TELEGRAM }, access: { 5: { all: true, sids: [] } } });
  await assert.rejects(actions.addGroup(MOD, 1, 1, 5, 'uidAlice=', MEMBER_GROUP), (e: any) => e.code === 'permission' && /groups\.members/.test(e.message));
  await assert.rejects(actions.serverGroups(MOD, 1, 1), (e: any) => e.code === 'permission');
  await assert.rejects(actions.messageServer(MOD, 1, 1, 'hi'), (e: any) => e.code === 'permission' && /vserver\.edit/.test(e.message));
  // Without clients.kick the kick is refused, the move (still allowed) is not.
  await loadRoleTable(fakeDb({ overrides: { moderator: MOD_WITH_TELEGRAM.filter((p) => p !== 'clients.kick') } }).prisma);
  await assert.rejects(actions.kick(MOD, 1, 1, 5, 'uidAlice='), (e: any) => e.code === 'permission');
  assert.equal(ts.commands.length, 0);
  assert.equal(await actions.move(MOD, 1, 1, 5, 'uidAlice=', AFK), 'Alice');
});

test('a virtual server without access is refused, also for a server-admin', async () => {
  const { actions, ts } = await setup({ access: { 4: { all: false, sids: [2] } } });
  await assert.rejects(actions.kick(SADMIN, 1, 1, 5, 'uidAlice='), (e: any) => e.code === 'access');
  await assert.rejects(actions.messageServer(SADMIN, 1, 1, 'hi'), (e: any) => e.code === 'access');
  assert.deepEqual((await actions.servers(SADMIN)).map((s) => s.sid), [2]);
  assert.equal(ts.commands.length, 0);
});

test('a client in a protected group cannot be kicked or moved by a non-admin; the admin can', async () => {
  const { actions, ts } = await setup({ overrides: { moderator: MOD_WITH_TELEGRAM }, access: { 5: { all: true, sids: [] } }, protectedSgids: [PROTECTED_GROUP] });
  await assert.rejects(actions.kick(MOD, 1, 1, 6, 'uidBoss='), (e: any) => e.code === 'protected' && /Boss/.test(e.message));
  await assert.rejects(actions.move(MOD, 1, 1, 6, 'uidBoss=', AFK), (e: any) => e.code === 'protected');
  assert.equal(ts.commands.length, 0);
  assert.equal(await actions.kick(ADMIN, 1, 1, 6, 'uidBoss='), 'Boss');
  assert.deepEqual(ts.commands.map((c) => c.cmd), ['clientkick']);
});

test('a clid that now belongs to someone else is "gone"', async () => {
  const { actions, ts } = await setup();
  await assert.rejects(actions.kick(ADMIN, 1, 1, 5, 'uidSomeoneElse='), (e: any) => e.code === 'gone');
  await assert.rejects(actions.messageClient(ADMIN, 1, 1, 99, 'uidAlice=', 'hi'), (e: any) => e.code === 'gone');
  assert.equal(ts.commands.length, 0);
});

test('the actions send the right commands and write the change log "via Telegram"', async () => {
  const { actions, ts, prisma, changes } = await setup();
  await actions.kick(ADMIN, 1, 1, 5, 'uidAlice=');
  await actions.move(ADMIN, 1, 1, 5, 'uidAlice=', AFK);
  await actions.addGroup(ADMIN, 1, 1, 5, 'uidAlice=', ADMIN_GROUP);
  await actions.messageClient(ADMIN, 1, 1, 5, 'uidAlice=', 'x'.repeat(1500));
  await actions.messageServer(ADMIN, 1, 1, 'hello all');
  ts.failWith('invalid channel');
  await assert.rejects(actions.move(ADMIN, 1, 1, 5, 'uidAlice=', 999), (e: any) => e.code === 'teamspeak');
  assert.deepEqual(ts.commands.map((c) => [c.cmd, c.params]), [
    ['clientkick', { clid: '5', reasonid: 5 }],
    ['clientmove', { clid: '5', cid: String(AFK) }],
    ['servergroupaddclient', { sgid: String(ADMIN_GROUP), cldbid: '50' }],
    ['sendtextmessage', { targetmode: 1, target: '5', msg: 'x'.repeat(1000) }],
    ['sendtextmessage', { targetmode: 3, msg: 'hello all' }],
    ['clientmove', { clid: '5', cid: '999' }],
  ]);
  await flushChangeLog(prisma);
  assert.equal(changes.length, 6);
  assert.ok(changes.every((c) => c.routePattern.endsWith('(via Telegram)') && JSON.parse(c.body).via === 'telegram' && c.username === 'boss'));
  assert.deepEqual(changes.map((c) => c.area), ['clients', 'clients', 'server-groups', 'clients', 'virtual-servers', 'clients']);
  assert.equal(changes[5].status, 'error');
  assert.equal(changes[5].errorMessage, 'invalid channel');
});

// --- chat: buttons, confirmation, typing ---------------------------------------------------------------

test('the online list leaves query clients out; the menu shows only what the role allows', async () => {
  const { chat } = await setup({ overrides: { moderator: MOD_WITH_TELEGRAM }, access: { 5: { all: true, sids: [] } } });
  const tg = fakeCaller();
  await chat.command(ctx(tg, MOD), 'online', '');
  assert.match(tg.last().text, /^Home \/ Main - 2 online/);
  assert.doesNotMatch(tg.last().text, /serveradmin/);
  assert.deepEqual(tg.buttons().map((b) => b.callback_data), ['c:5', 'c:6']);
  await chat.button(ctx(tg, MOD, 77), 'c:5');
  assert.equal(tg.calls.at(-1)!.method, 'editMessageText');
  assert.deepEqual(tg.buttons().map((b) => b.text), ['Move', 'Kick', 'Ban', 'Message', 'Back']);

  const admin = fakeCaller();
  await chat.command(ctx(admin, ADMIN), 'online', '');
  await chat.button(ctx(admin, ADMIN, 78), 'c:5');
  assert.deepEqual(admin.buttons().map((b) => b.text), ['Move', 'Kick', 'Ban', 'Server group', 'Message', 'Back']);
  // Group choice: only regular groups the client does not have yet.
  await chat.button(ctx(admin, ADMIN, 78), 'g:5');
  assert.deepEqual(admin.buttons().map((b) => b.callback_data), [`ga:5:${ADMIN_GROUP}`, `ga:5:${PROTECTED_GROUP}`, 'c:5']);
});

test('a long group list is paged instead of cut off (78 groups, reported in #506)', async () => {
  const { chat, ts } = await setup();
  const execute = ts.client.execute;
  ts.client.execute = async (sid: number, cmd: string, params: any) => (cmd === 'servergrouplist'
    ? Array.from({ length: 75 }, (_, i) => ({ sgid: 100 + i, name: `G${i}`, type: 1 }))
    : execute(sid, cmd, params));
  const tg = fakeCaller();
  await chat.command(ctx(tg, ADMIN), 'online', '');
  const seen = new Set<string>();
  let data = 'g:5';
  for (let page = 1; page <= 3; page++) {
    await chat.button(ctx(tg, ADMIN, 1), data);
    const buttons = tg.buttons();
    buttons.filter((b) => b.callback_data.startsWith('ga:')).forEach((b) => seen.add(b.callback_data));
    assert.ok(buttons.some((b) => b.text === `Page ${page}/3`));
    assert.equal(buttons.at(-1)!.callback_data, 'c:5');
    data = buttons.find((b) => b.text === '>')?.callback_data ?? '';
  }
  assert.equal(data, '', 'no next button on the last page');
  assert.equal(seen.size, 75);
  // A group from page 3 still leads to its confirmation.
  await chat.button(ctx(tg, ADMIN, 1), 'ga:5:174');
  assert.match(tg.last().text, /server group "G74"\?/);
});

test('ban: choose the time, confirm, then banclient with that time and a neutral reason', async () => {
  const { chat, ts, prisma, changes } = await setup();
  const tg = fakeCaller();
  await chat.command(ctx(tg, ADMIN), 'online', '');
  await chat.button(ctx(tg, ADMIN, 1), 'b:5');
  assert.equal(tg.last().text, 'Ban Alice for how long?');
  assert.deepEqual(tg.buttons().map((b) => `${b.text}=${b.callback_data}`), ['1 hour=bt:5:0', '1 day=bt:5:1', '7 days=bt:5:2', 'permanently=bt:5:3', 'Back=c:5']);
  await chat.button(ctx(tg, ADMIN, 1), 'bt:5:1');
  assert.equal(tg.last().text, 'Ban Alice (1 day)?');
  assert.equal(ts.commands.length, 0);
  await chat.button(ctx(tg, ADMIN, 1), tg.buttons().find((b) => b.text === 'Confirm')!.callback_data);
  assert.equal(tg.last().text, 'Alice was banned (1 day).');
  await chat.button(ctx(tg, ADMIN, 1), 'bt:5:3');
  await chat.button(ctx(tg, ADMIN, 1), tg.buttons().find((b) => b.text === 'Confirm')!.callback_data);
  assert.deepEqual(ts.commands.map((c) => [c.cmd, c.params]), [
    ['banclient', { clid: '5', time: 86_400, banreason: 'Banned via TS6 Orbit' }],
    ['banclient', { clid: '5', time: 0, banreason: 'Banned via TS6 Orbit' }],
  ]);
  await chat.button(ctx(tg, ADMIN, 1), 'bt:5:9');
  assert.match(tg.last().text, /expired/);
  await flushChangeLog(prisma);
  assert.deepEqual(changes.map((c) => c.routePattern), Array(2).fill('/servers/:configId/vs/:sid/clients/:clid/ban (via Telegram)'));
  assert.equal(changes[0].username, 'boss');
});

test('ban needs clients.ban, and protected groups refuse it for non-admins', async () => {
  const { chat, actions, ts } = await setup({ overrides: { moderator: MOD_WITH_TELEGRAM }, access: { 5: { all: true, sids: [] } }, protectedSgids: [PROTECTED_GROUP] });
  await assert.rejects(actions.ban(MOD, 1, 1, 6, 'uidBoss=', 3600), (e: any) => e.code === 'protected');
  await loadRoleTable(fakeDb({ overrides: { moderator: MOD_WITH_TELEGRAM.filter((p) => p !== 'clients.ban') } }).prisma);
  await assert.rejects(actions.ban(MOD, 1, 1, 5, 'uidAlice=', 3600), (e: any) => e.code === 'permission');
  const tg = fakeCaller();
  await chat.command(ctx(tg, MOD), 'online', '');
  await chat.button(ctx(tg, MOD, 1), 'c:5');
  assert.ok(!tg.buttons().some((b) => b.text === 'Ban'));
  await chat.button(ctx(tg, MOD, 1), 'b:5');
  assert.equal(tg.last().text, 'Your role does not allow this.');
  assert.equal(ts.commands.length, 0);
});

test('kick runs only after confirming, and once', async () => {
  const { chat, ts } = await setup();
  const tg = fakeCaller();
  await chat.command(ctx(tg, ADMIN), 'online', '');
  await chat.button(ctx(tg, ADMIN, 1), 'k:5');
  assert.match(tg.last().text, /Kick Alice from the server\?/);
  const yes = tg.buttons().find((b) => b.text === 'Confirm')!.callback_data;
  assert.equal(ts.commands.length, 0);
  await chat.button(ctx(tg, ADMIN, 1), yes);
  assert.equal(tg.last().text, 'Alice was kicked.');
  await chat.button(ctx(tg, ADMIN, 1), yes);
  assert.match(tg.last().text, /expired/);
  assert.deepEqual(ts.commands.map((c) => c.cmd), ['clientkick']);
});

test('a confirmation expires after 60 s, and cannot be used by someone else', async (t) => {
  const { chat, ts } = await setup();
  const tg = fakeCaller();
  await chat.command(ctx(tg, ADMIN), 'online', '');
  await chat.button(ctx(tg, ADMIN, 1), `mv:5:${AFK}`);
  assert.match(tg.last().text, /Move Alice to "AFK"\?/);
  const yes = tg.buttons().find((b) => b.text === 'Confirm')!.callback_data;
  // Another user (another chat) pressing the same data gets nothing.
  await chat.button(ctx(tg, SADMIN, 1), yes);
  assert.match(tg.last().text, /expired/);

  await chat.button(ctx(tg, ADMIN, 1), 'k:5');
  const yes2 = tg.buttons().find((b) => b.text === 'Confirm')!.callback_data;
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 61_000);
  await chat.button(ctx(tg, ADMIN, 1), yes2);
  assert.match(tg.last().text, /expired/);
  assert.equal(ts.commands.length, 0);
});

test('the check runs again on confirm: a protection added meanwhile refuses the kick', async () => {
  const opts = { overrides: { moderator: MOD_WITH_TELEGRAM }, access: { 5: { all: true, sids: [] } }, protectedSgids: [] as number[] };
  const { chat, ts } = await setup(opts);
  const tg = fakeCaller();
  await chat.command(ctx(tg, MOD), 'online', '');
  await chat.button(ctx(tg, MOD, 1), 'k:5');
  opts.protectedSgids.push(MEMBER_GROUP);
  await chat.button(ctx(tg, MOD, 1), tg.buttons().find((b) => b.text === 'Confirm')!.callback_data);
  assert.match(tg.last().text, /Not possible: Alice is in a protected server group/);
  assert.equal(ts.commands.length, 0);
});

test('a message to a client and to the server, and /cancel', async () => {
  const { chat, ts } = await setup();
  const tg = fakeCaller();
  await chat.command(ctx(tg, ADMIN), 'online', '');
  await chat.button(ctx(tg, ADMIN, 1), 'p:5');
  assert.match(tg.last().text, /Send the message for Alice/);
  assert.equal(await chat.text(ctx(tg, ADMIN), 'hello Alice'), true);
  assert.equal(tg.last().text, 'Message sent to Alice.');
  assert.equal(await chat.text(ctx(tg, ADMIN), 'just chatting'), false, 'no message is awaited any more');

  await chat.command(ctx(tg, ADMIN), 'msg', '');
  await chat.command(ctx(tg, ADMIN), 'cancel', '');
  assert.equal(tg.last().text, 'Cancelled.');
  assert.equal(await chat.text(ctx(tg, ADMIN), 'not sent'), false);
  await chat.command(ctx(tg, ADMIN), 'msg', 'maintenance at 8');
  assert.equal(tg.last().text, 'Message sent to the server.');
  assert.deepEqual(ts.commands.map((c) => c.params.msg), ['hello Alice', 'maintenance at 8']);
});

test('/msg without vserver.edit is refused before asking for text', async () => {
  const { chat, ts } = await setup({ overrides: { moderator: MOD_WITH_TELEGRAM }, access: { 5: { all: true, sids: [] } } });
  const tg = fakeCaller();
  await chat.command(ctx(tg, MOD), 'msg', '');
  assert.equal(tg.last().text, 'Your role does not allow this.');
  await chat.command(ctx(tg, MOD), 'msg', 'hi');
  assert.equal(tg.last().text, 'Your role does not allow this.');
  assert.equal(ts.commands.length, 0);
});

test('the server is asked when there are several, remembered when chosen, refused when access is gone', async () => {
  const access: Record<number, { all: boolean; sids: number[] }> = { 4: { all: true, sids: [] } };
  const { chat, linkUpdates } = await setup({ access });
  const tg = fakeCaller();
  const c = { ...ctx(tg, SADMIN), selected: { configId: null, sid: null } };
  await chat.command(c, 'online', '');
  assert.equal(tg.last().text, 'Choose the server:');
  assert.deepEqual(tg.buttons().map((b) => b.text), ['Home / Main', 'Home / Other']);
  await chat.button({ ...c, messageId: 3 }, 's:1');
  assert.equal(tg.last().text, 'Server: Home / Other');
  assert.deepEqual(linkUpdates[0].data, { serverConfigId: 1, sid: 2 });
  // Access to sid 2 taken away before the button is pressed again.
  access[4] = { all: false, sids: [1] };
  await chat.button({ ...c, messageId: 3 }, 's:1');
  assert.match(tg.last().text, /no longer available/);
});

// --- bot: buttons only from a linked user in a private chat ------------------------------------------

test('a button press from a group chat or an unlinked account does nothing but answer the press', async () => {
  const { prisma, chat, ts } = await setup();
  prisma.telegramLink.findUnique = async ({ where }: any) => (where.telegramUserId === '300'
    ? { id: 1, userId: 1, serverConfigId: 1, sid: 1, user: { id: 1, username: 'boss', role: 'admin', enabled: true, language: 'en' } } : null);
  const bot = new TelegramBot({ prisma, codes: new TelegramLinkCodes(), chat });
  const tg = fakeCaller();
  const press = (fromId: number, chatType: string) => bot.handleUpdate(tg.caller, {
    update_id: 1,
    callback_query: { id: `q${fromId}`, from: { id: fromId, is_bot: false, first_name: 'X' }, data: 'k:5', message: { message_id: 1, date: 0, chat: { id: fromId, type: chatType as any } } },
  } as any);
  await press(300, 'group');
  await press(301, 'private');
  assert.deepEqual(tg.calls.map((c) => c.method), ['answerCallbackQuery', 'answerCallbackQuery']);
  await press(300, 'private');
  assert.equal(tg.calls.at(-1)!.method, 'editMessageText');
  assert.equal(ts.commands.length, 0);
});
