import crypto from 'crypto';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { TelegramCaller } from './bot.js';
import { TelegramActionError, TelegramActions, type ActingUser, type OnlineClient, type ServerChoice } from './actions.js';
import type { TelegramTexts } from './texts.js';

// The conversation of a linked user (issue #506, stage 2): server choice, online list, a menu per
// client with the actions their role allows, a confirmation before kick, move and server group
// (his decision 5: 60 s), and typed messages. Buttons carry short keys only (callback_data is at
// most 64 bytes): clients by clid, looked up in the chat's last online list together with their
// unique id, so a clid reused after a reconnect never hits someone else.

const CONFIRM_TTL_MS = 60_000;
const TYPING_TTL_MS = 5 * 60_000;
const PAGE_SIZE = 30;
const TEXT_MAX = 4000;
/** Ban lengths offered (his decision 2026-12-09): 1 hour, 1 day, 7 days, permanent (0); index = texts.banTimes. */
const BAN_SECONDS = [3600, 86_400, 604_800, 0];

type Button = { text: string; callback_data: string };
type Keyboard = Button[][];

export interface ChatContext {
  api: TelegramCaller;
  chatId: number;
  /** The bot message the pressed button sits on, edited in place; undefined for a typed command. */
  messageId?: number;
  user: ActingUser;
  linkId: number;
  selected: { configId: number | null; sid: number | null };
  t: TelegramTexts;
}

type Pending =
  | { kind: 'kick'; configId: number; sid: number; client: OnlineClient }
  | { kind: 'ban'; configId: number; sid: number; client: OnlineClient; seconds: number; time: string }
  | { kind: 'move'; configId: number; sid: number; client: OnlineClient; cid: number; channel: string }
  | { kind: 'group'; configId: number; sid: number; client: OnlineClient; sgid: number; group: string };

type Typing = { kind: 'client'; configId: number; sid: number; client: OnlineClient } | { kind: 'server'; configId: number; sid: number };

export class TelegramChat {
  private lists = new Map<number, { configId: number; sid: number; clients: Map<number, OnlineClient>; channels: Map<number, string> }>();
  private serverChoices = new Map<number, ServerChoice[]>();
  private pending = new Map<string, Pending & { chatId: number; userId: number; expiresAt: number }>();
  private typing = new Map<number, Typing & { userId: number; expiresAt: number }>();

  constructor(private readonly prisma: PrismaClient, private readonly actions: TelegramActions) {}

  // --- commands -----------------------------------------------------------------------------------

  async command(ctx: ChatContext, command: string, args: string): Promise<boolean> {
    switch (command) {
      case 'server': await this.askServer(ctx); return true;
      case 'online': await this.online(ctx, 0); return true;
      case 'msg': {
        const sel = await this.server(ctx);
        if (!sel) return true;
        if (args) await this.sendServerMessage(ctx, sel, args);
        else if (!this.actions.may(ctx.user, 'vserver.edit')) await this.say(ctx, ctx.t.errPermission);
        else {
          this.typing.set(ctx.chatId, { kind: 'server', ...sel, userId: ctx.user.id, expiresAt: Date.now() + TYPING_TTL_MS });
          await this.say(ctx, ctx.t.typeMessageServer);
        }
        return true;
      }
      case 'cancel': {
        const had = this.typing.delete(ctx.chatId);
        await this.say(ctx, had ? ctx.t.cancelled : ctx.t.nothingToCancel);
        return true;
      }
      default: return false;
    }
  }

  /** Plain text: the message the user was asked for, if any. */
  async text(ctx: ChatContext, text: string): Promise<boolean> {
    const waiting = this.typing.get(ctx.chatId);
    if (!waiting || waiting.userId !== ctx.user.id || Date.now() > waiting.expiresAt) {
      this.typing.delete(ctx.chatId);
      return false;
    }
    this.typing.delete(ctx.chatId);
    if (waiting.kind === 'server') await this.sendServerMessage(ctx, waiting, text);
    else await this.act(ctx, async () => {
      const nick = await this.actions.messageClient(ctx.user, waiting.configId, waiting.sid, waiting.client.clid, waiting.client.uid, text);
      return ctx.t.messageSentClient(nick);
    });
    return true;
  }

  // --- buttons ------------------------------------------------------------------------------------

  async button(ctx: ChatContext, data: string): Promise<void> {
    const [key, a, b] = data.split(':');
    const num = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v) ? Number(v) : Number.NaN);
    switch (key) {
      case 's': return this.chooseServer(ctx, num(a));
      case 'o': return this.online(ctx, num(a) || 0);
      case 'c': return this.clientMenu(ctx, num(a));
      case 'k': return this.ask(ctx, num(a), (client, sel) => ({ kind: 'kick', ...sel, client }), (p) => ctx.t.confirmKick(p.client.nickname));
      case 'b': {
        const found = this.clientOf(ctx, num(a));
        if (!found) return this.show(ctx, ctx.t.errGone);
        if (!this.actions.may(ctx.user, 'clients.ban')) return this.show(ctx, ctx.t.errPermission);
        return this.show(ctx, ctx.t.chooseBanTime(found.client.nickname), [
          ...BAN_SECONDS.map((_, i) => [{ text: ctx.t.banTimes[i], callback_data: `bt:${found.client.clid}:${i}` }]),
          [{ text: ctx.t.btnBack, callback_data: `c:${found.client.clid}` }],
        ]);
      }
      case 'bt': {
        const i = num(b);
        if (!(i in BAN_SECONDS)) return this.show(ctx, ctx.t.expired);
        const time = ctx.t.banTimes[i];
        return this.ask(ctx, num(a), (client, sel) => ({ kind: 'ban', ...sel, client, seconds: BAN_SECONDS[i], time }), (p) => ctx.t.confirmBan(p.client.nickname, time));
      }
      case 'm': return this.pickChannel(ctx, num(a), num(b) || 0);
      case 'mv': {
        const list = this.lists.get(ctx.chatId);
        const cid = num(b);
        const channel = list?.channels.get(cid) ?? String(cid);
        return this.ask(ctx, num(a), (client, sel) => ({ kind: 'move', ...sel, client, cid, channel }), (p) => ctx.t.confirmMove(p.client.nickname, channel));
      }
      case 'g': return this.pickGroup(ctx, num(a), num(b) || 0);
      case 'ga': {
        const sgid = num(b);
        const groups = await this.actions.serverGroups(ctx.user, ...this.listServer(ctx)).catch(() => []);
        const group = groups.find((g) => g.sgid === sgid)?.name ?? String(sgid);
        return this.ask(ctx, num(a), (client, sel) => ({ kind: 'group', ...sel, client, sgid, group }), (p) => ctx.t.confirmGroup(p.client.nickname, group));
      }
      case 'p': {
        const found = this.clientOf(ctx, num(a));
        if (!found) return this.show(ctx, ctx.t.errGone);
        if (!this.actions.may(ctx.user, 'clients.message')) return this.show(ctx, ctx.t.errPermission);
        this.typing.set(ctx.chatId, { kind: 'client', ...found.sel, client: found.client, userId: ctx.user.id, expiresAt: Date.now() + TYPING_TTL_MS });
        return this.show(ctx, ctx.t.typeMessageClient(found.client.nickname));
      }
      case 'y': return this.confirm(ctx, a ?? '');
      case 'x': this.pending.delete(a ?? ''); return this.show(ctx, ctx.t.cancelled);
      default: return this.show(ctx, ctx.t.expired);
    }
  }

  // --- server choice ------------------------------------------------------------------------------

  /** The chat's server: the remembered one if still reachable, the only one if there is just one, else asks. */
  private async server(ctx: ChatContext): Promise<{ configId: number; sid: number } | null> {
    const { configId, sid } = ctx.selected;
    if (configId !== null && sid !== null && await this.actions.mayAccess(ctx.user, configId, sid)) return { configId, sid };
    const choices = await this.actions.servers(ctx.user);
    if (choices.length === 1) {
      await this.remember(ctx, choices[0]);
      return { configId: choices[0].configId, sid: choices[0].sid };
    }
    if (choices.length === 0) await this.say(ctx, ctx.t.noServers);
    else await this.askServer(ctx, choices);
    return null;
  }

  private async askServer(ctx: ChatContext, known?: ServerChoice[]): Promise<void> {
    const choices = known ?? await this.actions.servers(ctx.user);
    if (choices.length === 0) return void await this.say(ctx, ctx.t.noServers);
    this.serverChoices.set(ctx.chatId, choices);
    await this.say(ctx, ctx.t.chooseServer, choices.slice(0, 50).map((c, i) => [{ text: c.label.slice(0, 60), callback_data: `s:${i}` }]));
  }

  private async chooseServer(ctx: ChatContext, index: number): Promise<void> {
    const choice = this.serverChoices.get(ctx.chatId)?.[index];
    // Checked again: the list may be older than a change of the user's access.
    if (!choice || !(await this.actions.mayAccess(ctx.user, choice.configId, choice.sid))) return this.show(ctx, ctx.t.serverGone);
    await this.remember(ctx, choice);
    await this.show(ctx, ctx.t.serverChosen(choice.label));
  }

  private async remember(ctx: ChatContext, choice: ServerChoice): Promise<void> {
    await this.prisma.telegramLink.update({ where: { id: ctx.linkId }, data: { serverConfigId: choice.configId, sid: choice.sid } });
    ctx.selected = { configId: choice.configId, sid: choice.sid };
    this.lists.delete(ctx.chatId);
  }

  // --- online list and client menu ----------------------------------------------------------------

  private async online(ctx: ChatContext, page: number): Promise<void> {
    const sel = await this.server(ctx);
    if (!sel) return;
    let result;
    try {
      result = await this.actions.online(ctx.user, sel.configId, sel.sid);
    } catch (err) {
      return this.show(ctx, this.errorText(ctx.t, err));
    }
    const { clients, channels } = result;
    this.lists.set(ctx.chatId, { ...sel, clients: new Map(clients.map((c) => [c.clid, c])), channels });
    const label = await this.label(ctx, sel);
    if (clients.length === 0) return this.show(ctx, `${ctx.t.onlineTitle(label, 0)}\n\n${ctx.t.nobodyOnline}`);

    // Grouped by channel, in the order TeamSpeak lists the channels.
    const lines = [ctx.t.onlineTitle(label, clients.length), ''];
    for (const [cid, name] of channels) {
      const here = clients.filter((c) => c.cid === cid);
      if (here.length) lines.push(`${name}:`, ...here.map((c) => `  - ${c.nickname}`));
    }
    // Telegram takes 4096 characters; a very full server is cut, the buttons below still list everyone page by page.
    let text = lines.join('\n');
    if (text.length > TEXT_MAX) text = `${text.slice(0, TEXT_MAX)}\n...`;

    const pages = Math.ceil(clients.length / PAGE_SIZE);
    const p = Math.min(Math.max(page, 0), pages - 1);
    const keyboard: Keyboard = [];
    const slice = clients.slice(p * PAGE_SIZE, (p + 1) * PAGE_SIZE);
    for (let i = 0; i < slice.length; i += 2) {
      keyboard.push(slice.slice(i, i + 2).map((c) => ({ text: c.nickname.slice(0, 30), callback_data: `c:${c.clid}` })));
    }
    if (pages > 1) {
      keyboard.push([
        ...(p > 0 ? [{ text: ctx.t.btnPrev, callback_data: `o:${p - 1}` }] : []),
        { text: ctx.t.page(p + 1, pages), callback_data: `o:${p}` },
        ...(p < pages - 1 ? [{ text: ctx.t.btnNext, callback_data: `o:${p + 1}` }] : []),
      ]);
    }
    await this.show(ctx, text, keyboard);
  }

  /** "Connection / virtual server"; the list is read once per chat when the server was remembered or picked alone. */
  private async label(ctx: ChatContext, sel: { configId: number; sid: number }): Promise<string> {
    const find = () => this.serverChoices.get(ctx.chatId)?.find((c) => c.configId === sel.configId && c.sid === sel.sid)?.label;
    if (!find()) this.serverChoices.set(ctx.chatId, await this.actions.servers(ctx.user).catch(() => []));
    return find() ?? `#${sel.configId}/${sel.sid}`;
  }

  private clientOf(ctx: ChatContext, clid: number): { client: OnlineClient; sel: { configId: number; sid: number } } | null {
    const list = this.lists.get(ctx.chatId);
    const client = list?.clients.get(clid);
    return list && client ? { client, sel: { configId: list.configId, sid: list.sid } } : null;
  }

  private listServer(ctx: ChatContext): [number, number] {
    const list = this.lists.get(ctx.chatId);
    return [list?.configId ?? -1, list?.sid ?? -1];
  }

  private async clientMenu(ctx: ChatContext, clid: number): Promise<void> {
    const found = this.clientOf(ctx, clid);
    if (!found) return this.show(ctx, ctx.t.errGone);
    const { client } = found;
    const may = (p: Parameters<TelegramActions['may']>[1]) => this.actions.may(ctx.user, p);
    const row: Button[] = [];
    if (may('clients.move')) row.push({ text: ctx.t.btnMove, callback_data: `m:${clid}` });
    if (may('clients.kick')) row.push({ text: ctx.t.btnKick, callback_data: `k:${clid}` });
    if (may('clients.ban')) row.push({ text: ctx.t.btnBan, callback_data: `b:${clid}` });
    const row2: Button[] = [];
    if (may('groups.members')) row2.push({ text: ctx.t.btnGroup, callback_data: `g:${clid}` });
    if (may('clients.message')) row2.push({ text: ctx.t.btnMessage, callback_data: `p:${clid}` });
    const channel = this.lists.get(ctx.chatId)?.channels.get(client.cid) ?? String(client.cid);
    const text = row.length + row2.length ? ctx.t.clientMenu(client.nickname, channel) : `${ctx.t.clientMenu(client.nickname, channel)}\n\n${ctx.t.nothingAllowed}`;
    await this.show(ctx, text, [row, row2, [{ text: ctx.t.btnBack, callback_data: 'o:0' }]].filter((r) => r.length));
  }

  private async pickChannel(ctx: ChatContext, clid: number, page: number): Promise<void> {
    const found = this.clientOf(ctx, clid);
    if (!found) return this.show(ctx, ctx.t.errGone);
    let channels;
    try { channels = await this.actions.channels(ctx.user, found.sel.configId, found.sel.sid); } catch (err) { return this.show(ctx, this.errorText(ctx.t, err)); }
    const items = channels.filter((c) => c.cid !== found.client.cid).map((c) => ({ text: c.name.slice(0, 40), callback_data: `mv:${clid}:${c.cid}` }));
    await this.show(ctx, ctx.t.chooseChannel(found.client.nickname), this.pages(ctx, items, page, `m:${clid}`, `c:${clid}`));
  }

  private async pickGroup(ctx: ChatContext, clid: number, page: number): Promise<void> {
    const found = this.clientOf(ctx, clid);
    if (!found) return this.show(ctx, ctx.t.errGone);
    let groups;
    try { groups = await this.actions.serverGroups(ctx.user, found.sel.configId, found.sel.sid); } catch (err) { return this.show(ctx, this.errorText(ctx.t, err)); }
    const open = groups.filter((g) => !found.client.groups.includes(g.sgid));
    if (!open.length) return this.show(ctx, ctx.t.noGroups, [[{ text: ctx.t.btnBack, callback_data: `c:${clid}` }]]);
    const items = open.map((g) => ({ text: g.name.slice(0, 40), callback_data: `ga:${clid}:${g.sgid}` }));
    await this.show(ctx, ctx.t.chooseGroup(found.client.nickname), this.pages(ctx, items, page, `g:${clid}`, `c:${clid}`));
  }

  /** One button per row, PAGE_SIZE per page, with < page > below and a back button; `pageKey:<n>` opens page n. */
  private pages(ctx: ChatContext, items: Button[], page: number, pageKey: string, back: string): Keyboard {
    const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    const p = Math.min(Math.max(page, 0), pages - 1);
    const keyboard: Keyboard = items.slice(p * PAGE_SIZE, (p + 1) * PAGE_SIZE).map((b) => [b]);
    if (pages > 1) {
      keyboard.push([
        ...(p > 0 ? [{ text: ctx.t.btnPrev, callback_data: `${pageKey}:${p - 1}` }] : []),
        { text: ctx.t.page(p + 1, pages), callback_data: `${pageKey}:${p}` },
        ...(p < pages - 1 ? [{ text: ctx.t.btnNext, callback_data: `${pageKey}:${p + 1}` }] : []),
      ]);
    }
    keyboard.push([{ text: ctx.t.btnBack, callback_data: back }]);
    return keyboard;
  }

  // --- confirmation and running -------------------------------------------------------------------

  private async ask(
    ctx: ChatContext,
    clid: number,
    make: (client: OnlineClient, sel: { configId: number; sid: number }) => Pending,
    question: (p: Pending) => string,
  ): Promise<void> {
    const found = this.clientOf(ctx, clid);
    if (!found) return this.show(ctx, ctx.t.errGone);
    const pending = make(found.client, found.sel);
    this.prune();
    const id = crypto.randomBytes(6).toString('base64url');
    this.pending.set(id, { ...pending, chatId: ctx.chatId, userId: ctx.user.id, expiresAt: Date.now() + CONFIRM_TTL_MS });
    await this.show(ctx, question(pending), [[
      { text: ctx.t.btnConfirm, callback_data: `y:${id}` },
      { text: ctx.t.btnCancel, callback_data: `x:${id}` },
    ]]);
  }

  private async confirm(ctx: ChatContext, id: string): Promise<void> {
    const p = this.pending.get(id);
    this.pending.delete(id);
    if (!p || p.chatId !== ctx.chatId || p.userId !== ctx.user.id || Date.now() > p.expiresAt) return this.show(ctx, ctx.t.expired);
    // The actions check permission, access and protection again: the confirmation may be up to a minute old.
    await this.act(ctx, async () => {
      if (p.kind === 'ban') return ctx.t.banned(await this.actions.ban(ctx.user, p.configId, p.sid, p.client.clid, p.client.uid, p.seconds), p.time);
      if (p.kind === 'kick') return ctx.t.kicked(await this.actions.kick(ctx.user, p.configId, p.sid, p.client.clid, p.client.uid));
      if (p.kind === 'move') return ctx.t.moved(await this.actions.move(ctx.user, p.configId, p.sid, p.client.clid, p.client.uid, p.cid), p.channel);
      return ctx.t.groupGiven(await this.actions.addGroup(ctx.user, p.configId, p.sid, p.client.clid, p.client.uid, p.sgid), p.group);
    });
  }

  private async sendServerMessage(ctx: ChatContext, sel: { configId: number; sid: number }, text: string): Promise<void> {
    await this.act(ctx, async () => {
      await this.actions.messageServer(ctx.user, sel.configId, sel.sid, text);
      return ctx.t.messageSentServer;
    });
  }

  private async act(ctx: ChatContext, run: () => Promise<string>): Promise<void> {
    let text: string;
    try { text = await run(); } catch (err) { text = this.errorText(ctx.t, err); }
    await this.show(ctx, text);
  }

  private errorText(t: TelegramTexts, err: unknown): string {
    if (!(err instanceof TelegramActionError)) return t.errTeamspeak(String((err as any)?.message ?? err));
    switch (err.code) {
      case 'permission': return t.errPermission;
      case 'access': return t.errAccess;
      case 'protected': return t.errProtected(err.message);
      case 'gone': return t.errGone;
      case 'no-webquery': return t.errNoWebquery;
      default: return t.errTeamspeak(err.message);
    }
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, p] of this.pending) if (now > p.expiresAt) this.pending.delete(id);
    for (const [chat, w] of this.typing) if (now > w.expiresAt) this.typing.delete(chat);
  }

  // --- sending ------------------------------------------------------------------------------------

  /** A new message. */
  private async say(ctx: ChatContext, text: string, keyboard?: Keyboard): Promise<void> {
    await ctx.api.call('sendMessage', { chat_id: ctx.chatId, text, ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}) });
  }

  /** The pressed button's message, replaced; a new message for a typed command. */
  private async show(ctx: ChatContext, text: string, keyboard?: Keyboard): Promise<void> {
    if (ctx.messageId === undefined) return this.say(ctx, text, keyboard);
    await ctx.api.call('editMessageText', {
      chat_id: ctx.chatId, message_id: ctx.messageId, text,
      reply_markup: { inline_keyboard: keyboard ?? [] },
    }).catch(async (err: any) => {
      // "message is not modified" (same page pressed again) needs nothing; anything else gets a new message.
      if (!/not modified/i.test(String(err?.message))) await this.say(ctx, text, keyboard);
    });
  }
}
