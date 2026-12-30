import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { TelegramBot, parseCommand, type TelegramCaller } from './bot.js';
import { TelegramLinkCodes } from './link-codes.js';
import { encrypt } from '../utils/crypto.js';
import { flushChangeLog } from '../utils/change-log.js';
import type { TgUpdate } from './api.js';

// --- A database stand-in with just what the bot touches ------------------------------------------

interface FakeUser { id: number; username: string; role: string; enabled: boolean; language: string | null }

function fakeDb(users: FakeUser[], settings: Record<string, string> = {}) {
  const links: any[] = [];
  const changes: any[] = [];
  let nextId = 1;
  const withUser = (l: any) => (l ? { ...l, user: users.find((u) => u.id === l.userId) } : null);
  const prisma: any = {
    appSetting: {
      findMany: async ({ where }: any) => where.key.in.filter((k: string) => k in settings).map((k: string) => ({ key: k, value: settings[k] })),
      findUnique: async ({ where }: any) => (where.key in settings ? { key: where.key, value: settings[where.key] } : null),
    },
    user: { findUnique: async ({ where }: any) => users.find((u) => u.id === where.id) ?? null },
    telegramLink: {
      findUnique: async ({ where }: any) => withUser(links.find((l) => (where.telegramUserId !== undefined ? l.telegramUserId === where.telegramUserId : l.userId === where.userId))),
      deleteMany: async ({ where }: any) => {
        const before = links.length;
        for (let i = links.length - 1; i >= 0; i--) {
          if ((where.id !== undefined && links[i].id === where.id) || (where.userId !== undefined && links[i].userId === where.userId)) links.splice(i, 1);
        }
        return { count: before - links.length };
      },
      create: async ({ data }: any) => {
        if (links.some((l) => l.telegramUserId === data.telegramUserId || l.userId === data.userId)) throw new Error('unique constraint');
        links.push({ id: nextId++, createdAt: new Date(), ...data });
      },
    },
    $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
    uiChangeLog: { createMany: async ({ data }: any) => { changes.push(...data); } },
  };
  return { prisma, links, changes };
}

/** Records what the bot sends; answers like Telegram would. */
function fakeCaller() {
  const calls: { method: string; params: any }[] = [];
  const caller: TelegramCaller = { call: async (method: string, params: any = {}) => { calls.push({ method, params }); return true as any; } };
  const sent = () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.params.text as string);
  return { caller, calls, sent };
}

let updateId = 1;
function message(fromId: number, text: string, opts: { chatType?: string; ageS?: number; lang?: string } = {}): TgUpdate {
  return {
    update_id: updateId++,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000) - (opts.ageS ?? 0),
      chat: { id: fromId, type: (opts.chatType ?? 'private') as any },
      from: { id: fromId, is_bot: false, first_name: 'Tg', last_name: `User${fromId}`, username: `tg${fromId}`, language_code: opts.lang ?? 'en' },
      text,
    },
  };
}

const USERS: FakeUser[] = [
  { id: 1, username: 'boss', role: 'admin', enabled: true, language: 'en' },
  { id: 2, username: 'watcher', role: 'viewer', enabled: true, language: null },
  { id: 3, username: 'gone', role: 'admin', enabled: false, language: null },
  { id: 4, username: 'sadmin', role: 'server-admin', enabled: true, language: 'de' },
];

function setup() {
  const db = fakeDb(USERS.map((u) => ({ ...u })));
  const codes = new TelegramLinkCodes();
  const bot = new TelegramBot({ prisma: db.prisma, codes });
  return { ...db, codes, bot };
}

test('parseCommand', () => {
  assert.deepEqual(parseCommand('/start ABC'), { command: 'start', args: 'ABC' });
  assert.deepEqual(parseCommand('/Help@MyBot'), { command: 'help', args: '' });
  assert.deepEqual(parseCommand('/start@MyBot\nCODE\nx '), { command: 'start', args: 'CODE\nx' });
  assert.deepEqual(parseCommand('/start   x'), { command: 'start', args: 'x' });
  for (const text of ['hello', '/', '/start-x', '/start@ CODE', '/start@Bot-x', `/${'a'.repeat(33)}`]) assert.equal(parseCommand(text), null, text);
  assert.equal(parseCommand(undefined), null);
});

test('an unknown account only hears "not linked", and not over and over', async () => {
  const { bot } = setup();
  const tg = fakeCaller();
  await bot.handleUpdate(tg.caller, message(100, 'hi'));
  await bot.handleUpdate(tg.caller, message(100, '/start'));
  assert.equal(tg.sent().length, 1);
  assert.match(tg.sent()[0], /not linked/);
});

test('group chats, other bots and old messages are ignored', async () => {
  const { bot } = setup();
  const tg = fakeCaller();
  await bot.handleUpdate(tg.caller, message(101, '/help', { chatType: 'group' }));
  await bot.handleUpdate(tg.caller, message(102, '/help', { chatType: 'supergroup' }));
  await bot.handleUpdate(tg.caller, message(103, '/help', { ageS: 600 }));
  const fromBot = message(104, '/help');
  fromBot.message!.from!.is_bot = true;
  await bot.handleUpdate(tg.caller, fromBot);
  assert.equal(tg.calls.length, 0);
});

test('a right code links the account, is written to the change log, and works once', async () => {
  const { bot, codes, links, prisma, changes } = setup();
  const tg = fakeCaller();
  const { code } = codes.issue(1)!;
  await bot.handleUpdate(tg.caller, message(200, `/start ${code}`));
  assert.equal(links.length, 1);
  assert.equal(links[0].userId, 1);
  assert.equal(links[0].telegramUserId, '200');
  assert.match(tg.sent()[0], /Linked to the TS6 Orbit account "boss"/);
  await flushChangeLog(prisma);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].area, 'telegram');
  assert.equal(changes[0].username, 'boss');
  assert.match(changes[0].routePattern, /via Telegram/);

  // The same code again, from another account: used up.
  await bot.handleUpdate(tg.caller, message(201, `/start ${code}`));
  assert.equal(links.length, 1);
  assert.match(tg.sent()[1], /wrong or no longer valid/);
});

test('wrong code, role without telegram.use and disabled account do not link', async () => {
  const { bot, codes, links } = setup();
  const tg = fakeCaller();
  await bot.handleUpdate(tg.caller, message(300, '/start NOPENOPE'));
  await bot.handleUpdate(tg.caller, message(301, `/start ${codes.issue(2)!.code}`));
  await bot.handleUpdate(tg.caller, message(302, `/start ${codes.issue(3)!.code}`));
  assert.equal(links.length, 0);
  assert.match(tg.sent()[0], /wrong or no longer valid/);
  assert.match(tg.sent()[1], /may not use the Telegram bot/);
  assert.match(tg.sent()[2], /disabled/);
});

test('an account linked to someone else cannot take a second user; the same user may re-link', async () => {
  const { bot, codes, links } = setup();
  const tg = fakeCaller();
  await bot.handleUpdate(tg.caller, message(400, `/start ${codes.issue(1)!.code}`));
  await bot.handleUpdate(tg.caller, message(400, `/start ${codes.issue(4)!.code}`));
  assert.equal(links.length, 1);
  assert.equal(links[0].userId, 1);
  assert.match(tg.sent()[1], /already linked to another/);
  await bot.handleUpdate(tg.caller, message(400, `/start ${codes.issue(1)!.code}`));
  assert.equal(links.length, 1);
  assert.match(tg.sent()[2], /Linked to/);
});

test('a linked user who loses telegram.use is refused at once, can still unlink', async () => {
  const { bot, codes, links, prisma } = setup();
  const tg = fakeCaller();
  await bot.handleUpdate(tg.caller, message(500, `/start ${codes.issue(4)!.code}`));
  assert.match(tg.sent()[0], /Verknüpft mit/, 'the manager account language wins');
  (await prisma.user.findUnique({ where: { id: 4 } })).role = 'moderator';
  await bot.handleUpdate(tg.caller, message(500, '/start'));
  assert.match(tg.sent()[1], /darf den Telegram-Bot nicht nutzen/);
  await bot.handleUpdate(tg.caller, message(500, '/unlink'));
  assert.equal(links.length, 0);
  assert.match(tg.sent()[2], /nicht mehr verknüpft/);
});

test('a button press is always answered', async () => {
  const { bot } = setup();
  const tg = fakeCaller();
  await bot.handleUpdate(tg.caller, { update_id: 9, callback_query: { id: 'cb1', from: { id: 1, is_bot: false, first_name: 'x' }, data: 'x' } });
  assert.deepEqual(tg.calls.map((c) => c.method), ['answerCallbackQuery']);
});

// --- The whole loop against a local stand-in of the Bot API ---------------------------------------

const TOKEN = '123456789:TEST_ONLY_not_a_real_bot_token_000';

async function stubApi(handler: (method: string, body: any) => { status?: number; json: any } | Promise<{ status?: number; json: any }>) {
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      paths.push(req.url ?? '');
      const method = (req.url ?? '').split('/').pop() ?? '';
      const out = await handler(method, raw ? JSON.parse(raw) : {});
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.json));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, paths, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

function captureConsole() {
  const lines: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of ['log', 'warn', 'error'] as const) console[k] = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  return { lines, restore: () => Object.assign(console, orig) };
}

test('polling loop: starts, answers an update, stops cleanly; the token stays out of logs and status', async () => {
  const sent: any[] = [];
  let polls = 0;
  const api = await stubApi(async (method, body) => {
    if (method === 'getMe') return { json: { ok: true, result: { id: 1, is_bot: true, username: 'test_ts6_bot' } } };
    if (method === 'getUpdates') {
      polls++;
      if (polls === 1) return { json: { ok: true, result: [message(900, '/help')] } };
      await new Promise((r) => setTimeout(r, 200));
      return { json: { ok: true, result: [] } };
    }
    if (method === 'sendMessage') sent.push(body);
    return { json: { ok: true, result: true } };
  });
  const out = captureConsole();
  try {
    const db = fakeDb(USERS, { telegram_enabled: 'true', telegram_bot_token: encrypt(TOKEN), telegram_api_base_url: api.url });
    const bot = new TelegramBot({ prisma: db.prisma, codes: new TelegramLinkCodes() });
    await bot.start();
    for (let i = 0; i < 50 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chat_id, 900);
    assert.equal(bot.status().state, 'running');
    assert.equal(bot.status().botUsername, 'test_ts6_bot');
    assert.ok(api.paths.every((p) => p.startsWith(`/bot${TOKEN}/`)), 'every call goes to /bot<token>/<method>');
    const started = Date.now();
    await bot.stop();
    assert.ok(Date.now() - started < 2000, 'stop does not wait for the long poll');
    assert.equal(bot.status().state, 'off');
  } finally {
    out.restore();
    await api.close();
  }
  assert.ok(!out.lines.join('\n').includes(TOKEN), 'token never logged');
});

test('a token Telegram refuses stops the loop with a readable error and no token in it', async () => {
  const api = await stubApi(() => ({ status: 401, json: { ok: false, error_code: 401, description: `Unauthorized for ${TOKEN}` } }));
  const out = captureConsole();
  try {
    const db = fakeDb(USERS, { telegram_enabled: 'true', telegram_bot_token: encrypt(TOKEN), telegram_api_base_url: api.url });
    const bot = new TelegramBot({ prisma: db.prisma, codes: new TelegramLinkCodes() });
    await bot.start();
    for (let i = 0; i < 50 && bot.status().state !== 'error'; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(bot.status().state, 'error');
    assert.match(bot.status().error!, /does not accept this bot token/);
    assert.equal(api.paths.length, 1, 'no retries with a refused token');
    await bot.stop();
  } finally {
    out.restore();
    await api.close();
  }
  assert.ok(!out.lines.join('\n').includes(TOKEN));
});

test('a 429 waits retry_after and the error never carries the token', async () => {
  let calls = 0;
  const waits: number[] = [];
  const api = await stubApi((method) => {
    if (method === 'getMe' && ++calls === 1) return { status: 429, json: { ok: false, error_code: 429, description: `Too Many Requests ${TOKEN}`, parameters: { retry_after: 7 } } };
    if (method === 'getMe') return { json: { ok: true, result: { username: 'b' } } };
    if (method === 'getUpdates') return { json: { ok: true, result: [] } };
    return { json: { ok: true, result: true } };
  });
  const out = captureConsole();
  try {
    const db = fakeDb(USERS, { telegram_enabled: 'true', telegram_bot_token: encrypt(TOKEN), telegram_api_base_url: api.url });
    const bot = new TelegramBot({ prisma: db.prisma, codes: new TelegramLinkCodes(), sleep: async (ms) => { waits.push(ms); } });
    await bot.start();
    for (let i = 0; i < 50 && bot.status().state !== 'running'; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(waits[0], 7000);
    assert.equal(bot.status().state, 'running');
    await bot.stop();
  } finally {
    out.restore();
    await api.close();
  }
  assert.ok(!out.lines.join('\n').includes(TOKEN));
});

test('switched off or without a token, nothing runs', async () => {
  const off = new TelegramBot({ prisma: fakeDb(USERS, { telegram_enabled: 'false' }).prisma, codes: new TelegramLinkCodes() });
  await off.start();
  assert.equal(off.status().state, 'off');
  const noToken = new TelegramBot({ prisma: fakeDb(USERS, { telegram_enabled: 'true' }).prisma, codes: new TelegramLinkCodes() });
  await noToken.start();
  assert.equal(noToken.status().state, 'error');
});
