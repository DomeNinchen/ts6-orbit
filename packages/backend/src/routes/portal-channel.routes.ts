import { Router, Request, Response, NextFunction } from 'express';
import {
  PORTAL_CHANNEL_CHANGES_PER_MINUTE,
  portalChannelOptions,
  portalChannelProblem,
  type PortalChannelBody,
  type PortalChannelView,
  type UiChangeMethod,
} from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { AppError, TSApiError } from '../middleware/error-handler.js';
import { portalClient } from '../utils/portal.js';
import { channelUidOf, deletionTime, emptyFor, holdsAnother, lastUse, liveChannel, peopleIn, readChannels, tsText } from '../utils/portal-channels.js';
import { ChangeLimiter, oneAtATime, recordPortalChange } from '../utils/portal-groups.js';

// The portal function "Own channel" (#706), mounted behind portalAuth and requirePortalFeature('channel'):
// one permanent channel per identity below the channel the admin chose. Only the channel stored for the
// signed-in identity is ever touched; no id comes from the request.
export const portalChannelRoutes: Router = Router();

export const portalChannelLimiter = new ChangeLimiter(PORTAL_CHANNEL_CHANGES_PER_MINUTE, 60_000);

const prismaOf = (req: Request) => req.app.locals.prisma as PrismaClient;
const poolOf = (req: Request) => req.app.locals.connectionPool as ConnectionPool;

/** The stored own channel, how it looks in TeamSpeak right now, and the answer for the page. */
async function read(req: Request) {
  const { serverConfigId, sid, uid } = req.portalUser!;
  const client = portalClient(poolOf(req), serverConfigId);
  const [stored, channels, info] = await Promise.all([
    prismaOf(req).portalChannel.findUnique({ where: { serverConfigId_sid_uid: { serverConfigId, sid, uid } } }),
    readChannels(client, sid),
    client.execute(sid, 'serverinfo'),
  ]);
  const { parentChannelId, deleteEmptyDays } = portalChannelOptions(req.portalSettings!);
  const live = stored && await liveChannel(prismaOf(req), poolOf(req), stored, channels);
  const people = live ? peopleIn(channels, live.cid) : 0;
  const emptySeconds = live ? emptyFor(channels, live.cid) : -1;
  // Somebody is in it, or a channel of somebody else's below it keeps it.
  const stays = !stored || emptySeconds < 0 || (deleteEmptyDays > 0 && await holdsAnother(prismaOf(req), stored, channels));
  const uptime = Number(info?.[0]?.virtualserver_uptime) || 0;
  const view: PortalChannelView = {
    channel: stored && live ? {
      name: live.name,
      topic: live.topic,
      hasPassword: live.hasPassword,
      people,
      deletedAt: stays ? null : deletionTime(lastUse(stored, emptySeconds, uptime, new Date()), deleteEmptyDays)?.toISOString() ?? null,
    } : null,
    parentName: channels.find((c) => c.cid === parentChannelId)?.name ?? null,
    deleteEmptyDays,
  };
  return { client, channels, stored: live ? stored : null, view };
}

portalChannelRoutes.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json((await read(req)).view);
  } catch (err) { next(err); }
});

const GONE = () => new AppError(409, 'You have no own channel (any more)', undefined, 'CHANNEL_GONE');
const OCCUPIED = () => new AppError(409, 'More people are in the channel now', undefined, 'CHANNEL_OCCUPIED');
const NOT_SET_UP = () => new AppError(409, 'The channel or the channel group an admin chose for own channels no longer exists. Please ask an admin.', undefined, 'CHANNEL_NOT_SET_UP');

/** TeamSpeak's refusals (measured on beta15) as answers for the visitor; what only an admin can fix also goes to the log. */
function refusal(req: Request, step: string, err: unknown): unknown {
  if (!(err instanceof TSApiError)) return err;
  if (err.code === 771) return new AppError(409, 'A channel with this name exists already', undefined, 'CHANNEL_NAME_TAKEN');
  if (err.code === 1541 || err.code === 1542) return new AppError(400, 'TeamSpeak does not accept this name or topic', undefined, 'CHANNEL_INVALID');
  if (err.code === 772) return OCCUPIED();
  // No answer at all: portalErrors says so.
  if (err.code === -1) return err;
  if (err.code === 768 && step !== 'channelcreate' && step !== 'setclientchannelgroup') return GONE();
  const { serverConfigId, sid } = req.portalUser!;
  console.warn(`[Portal] Own channel on ${serverConfigId}/${sid}: ${step} failed: ${tsText(err)}`);
  if (err.code === 2568) return new AppError(409, 'The TeamSpeak login of this portal lacks a permission for this. Please ask an admin.', undefined, 'CHANNEL_POWER');
  if (err.code === 768 || err.code === 2560) return NOT_SET_UP();
  return new AppError(409, 'TeamSpeak refused this', err.message, 'CHANNEL_REFUSED');
}

function bodyOf(req: Request, create: boolean): PortalChannelBody {
  const { name, topic, password } = (req.body ?? {}) as PortalChannelBody;
  const problem = portalChannelProblem({ name, topic, password }, create);
  if (problem) throw new AppError(400, `Invalid ${problem}`, problem, 'CHANNEL_INVALID');
  return { name: name?.trim(), topic, password };
}

/** The given fields the way TeamSpeak names them. */
const properties = (b: PortalChannelBody) => ({
  ...(b.name === undefined ? {} : { channel_name: b.name }),
  ...(b.topic === undefined ? {} : { channel_topic: b.topic }),
  ...(b.password === undefined ? {} : { channel_password: b.password }),
});

/** What the change log gets; of the password only whether it was set or removed. */
interface LogEntry { cid?: number; body: Record<string, unknown> }
const logged = (b: PortalChannelBody) => ({
  ...(b.name === undefined ? {} : { channel: b.name }),
  ...(b.topic === undefined ? {} : { topic: b.topic }),
  ...(b.password === undefined ? {} : { passwordSet: b.password !== '' }),
});

/** One change at a time per identity, limited per minute, recorded whatever the answer was. */
function change(method: UiChangeMethod, run: (req: Request, log: LogEntry) => Promise<void>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const user = req.portalUser!;
    if (!portalChannelLimiter.take(user.id)) {
      next(new AppError(429, 'Too many changes, please wait a minute', undefined, 'TOO_FAST'));
      return;
    }
    const startedAt = Date.now();
    const log: LogEntry = { body: {} };
    let error: string | null = null;
    res.on('finish', () => {
      void recordPortalChange(req, user, { method, route: '/portal/channel', targetId: log.cid ? String(log.cid) : null, body: log.body, httpStatus: res.statusCode, error, startedAt });
    });
    try {
      await oneAtATime(user.id, () => run(req, log));
      // No view: the change is made, and a failing read now must not turn it into an error.
      res.status(204).send();
    } catch (err: any) {
      error = err instanceof TSApiError ? `TeamSpeak error ${err.code}` : String(err?.code ?? err?.message ?? err);
      next(err);
    }
  };
}

portalChannelRoutes.post('/', change('POST', async (req, log) => {
  const body = bodyOf(req, true);
  log.body = logged(body);
  const { serverConfigId, sid, uid, cldbid, nickname } = req.portalUser!;
  const { client, channels, view } = await read(req);
  if (view.channel) throw new AppError(409, 'You already have an own channel', undefined, 'CHANNEL_EXISTS');
  if (view.parentName === null) throw NOT_SET_UP();
  const { parentChannelId, channelGroupId } = portalChannelOptions(req.portalSettings!);
  const giver = poolOf(req).getBotClient(serverConfigId);
  let step = 'channelcreate';
  let cid = 0;
  let answered = false;
  // The one with this name that was not there before; the name was free below this parent (else 771).
  const findCreated = async () => (await readChannels(client, sid)).find((c) => c.pid === parentChannelId && c.name === body.name && !channels.some((old) => old.cid === c.cid))?.cid || 0;
  try {
    const created = await giver.executeJsonBody(sid, 'channelcreate', { ...properties(body), cpid: parentChannelId, channel_flag_permanent: 1 });
    answered = true;
    // TeamSpeak 6 sometimes answers a bare "ok" without the id.
    cid = Number(created?.[0]?.cid) || await findCreated();
    if (!cid) throw new AppError(502, 'TeamSpeak did not say which channel it created');
    log.cid = cid;
    step = 'setclientchannelgroup';
    await giver.executePost(sid, step, { cgid: channelGroupId, cid, cldbid });
    const row = { cid, cldbid, nickname, channelUid: await channelUidOf(client, sid, cid), createdAt: new Date(), lastUsedAt: new Date(), checkedAt: new Date() };
    await prismaOf(req).portalChannel.upsert({
      where: { serverConfigId_sid_uid: { serverConfigId, sid, uid } },
      create: { serverConfigId, sid, uid, ...row },
      update: row,
    });
  } catch (err) {
    // The answer got lost: the channel may be there, or somebody else made one with this name meanwhile. So it is not deleted.
    if (!cid && (answered || (err instanceof TSApiError && err.code === -1))) {
      console.warn(`[Portal] A channel "${body.name}" may have been left behind below channel ${parentChannelId} on ${serverConfigId}/${sid}: ${tsText(err)}`);
    }
    // Not half a channel: one without its owner's group, or one the portal does not know about.
    if (cid) {
      await giver.executePost(sid, 'channeldelete', { cid, force: 1 })
        .catch((e) => console.warn(`[Portal] Channel ${cid} on ${serverConfigId}/${sid} was left behind after ${step} failed: ${tsText(e)}`));
    }
    throw refusal(req, step, err);
  }
}));

portalChannelRoutes.put('/', change('PUT', async (req, log) => {
  const body = bodyOf(req, false);
  log.body = logged(body);
  const { stored } = await read(req);
  if (!stored) throw GONE();
  log.cid = stored.cid;
  if (Object.keys(properties(body)).length === 0) return;
  try {
    await poolOf(req).getBotClient(stored.serverConfigId).executeJsonBody(stored.sid, 'channeledit', { cid: stored.cid, ...properties(body) });
  } catch (err) { throw refusal(req, 'channeledit', err); }
}));

// ?people=N: how many the visitor was told would be put out (his decision 7). More than that now: ask again.
portalChannelRoutes.delete('/', change('DELETE', async (req, log) => {
  const { stored, view } = await read(req);
  if (!stored || !view.channel) throw GONE();
  log.cid = stored.cid;
  log.body = { channel: view.channel.name, people: view.channel.people };
  const confirmed = Number(req.query.people) || 0;
  if (view.channel.people > confirmed) throw OCCUPIED();
  try {
    await poolOf(req).getBotClient(stored.serverConfigId).executePost(stored.sid, 'channeldelete', { cid: stored.cid, force: confirmed > 0 ? 1 : 0 });
  } catch (err) { throw refusal(req, 'channeldelete', err); }
  await prismaOf(req).portalChannel.deleteMany({ where: { id: stored.id } });
}));
