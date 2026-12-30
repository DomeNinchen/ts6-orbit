import { Router, Request, Response } from 'express';
import { requirePermission, requireRole } from '../middleware/rbac.js';
import { requireServerAccess } from '../middleware/server-access.js';
import { AppError } from '../middleware/error-handler.js';
import { WebQueryClient } from '../ts-client/webquery-client.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import type { ServerLifecycle } from '../ts-client/server-lifecycle.js';
import { widgetDataCache } from './widget-public.routes.js';
import { encrypt, decryptOrNull, REENTER_ON_CONNECTION, UNDECRYPTABLE_HINT } from '../utils/crypto.js';
import { diagnoseConnection } from '../utils/connection-diagnosis.js';
import { builtInStreamDefaults, getStreamDefaults, parseStreamDefaults, setStreamDefaults, type StreamDefaults } from '../utils/stream-defaults.js';
import { STREAM_PRESETS } from '../voice/streaming/types.js';
import type { BotEngine } from '../bot-engine/engine.js';
import type { DiagnosisRequest } from '@ts6/common';
import { isDryRun, sendBulk, sendPreview } from '../utils/bulk.js';
import { messageServers, parseServerMessage } from '../utils/server-message.js';

export const serverRoutes: Router = Router();

const lifecycle = (req: Request): ServerLifecycle => req.app.locals.serverLifecycle;

// List all configured TS server connections. Admins see everything; every
// other role only sees servers they've actually been granted access to
// (see UserServerAccess) - previously this returned every server to every
// authenticated user regardless of role, which is what let a fresh viewer
// with zero grants still see (and pick) a server in the header dropdown,
// only to hit "no access" once they tried to use it.
serverRoutes.get('/', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const servers = await prisma.tsServerConfig.findMany({
      where: req.user!.role === 'admin' ? undefined : {
        userAccess: { some: { userId: req.user!.id } },
      },
      select: {
        id: true, name: true, host: true, webqueryPort: true,
        useHttps: true, sshPort: true, enabled: true,
        createdAt: true, sshUsername: true, pingHost: true,
        recordUserHistory: true, recordConnectionJournal: true,
        botQueryName: true, botApiKey: true,
        apiKey: true,
      },
      orderBy: { id: 'asc' },
    });

    // The two capability flags are what the UI hides pages by: a connection
    // without an API key has no WebQuery (only the music bots work on it), one
    // without an SSH login has no live events for bot flows.
    res.json(servers.map((s: any) => ({
      ...s,
      hasWebQuery: !!s.apiKey,
      apiKey: undefined,
      hasSshCredentials: !!s.sshUsername,
      sshUsername: undefined,
      hasBotIdentity: !!s.botApiKey,
      botApiKey: undefined,
    })));
  } catch (err) { next(err); }
});

// Add new TS server connection
serverRoutes.post('/', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { name, host, webqueryPort, apiKey, useHttps, sshPort, sshUsername, sshPassword, pingHost, recordUserHistory, recordConnectionJournal } = req.body;
    // The API key is optional: a connection without one (a hosted server whose
    // provider gives out no WebQuery access) still runs the music bots.
    if (!name || !host) throw new AppError(400, 'Name and host are required');

    const prisma = req.app.locals.prisma;
    // H8: Encrypt sensitive fields at rest
    const server = await prisma.tsServerConfig.create({
      data: {
        name,
        host,
        webqueryPort: webqueryPort || 10080,
        apiKey: apiKey ? encrypt(apiKey) : null,
        useHttps: useHttps || false,
        sshPort: sshPort || 10022,
        sshUsername: sshUsername || null,
        sshPassword: sshPassword ? encrypt(sshPassword) : null,
        // Left blank in the dialog it arrives as '' - stored as null ("unset",
        // the dashboard then pings `host`), like the SSH fields above.
        pingHost: pingHost || null,
        // Only an explicit false switches it off; a client that doesn't know
        // about the option gets the default, which is on.
        recordUserHistory: recordUserHistory !== false,
        recordConnectionJournal: recordConnectionJournal !== false,
      },
    });

    // Brings the connection up everywhere it is used, before the answer: the UI
    // starts using the new connection the moment it gets the id.
    await lifecycle(req).created(server.id);

    res.status(201).json({ id: server.id, name: server.name });
  } catch (err) { next(err); }
});

// Get server connection details. Mounted outside the :configId routes that get
// requireServerAccess in app.ts, so it is applied here: without it any signed-in
// user could read the connection details of a server they were never granted.
serverRoutes.get('/:configId', requireServerAccess(), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const server = await prisma.tsServerConfig.findUnique({
      where: { id: Number.parseInt(String(req.params.configId)) },
    });
    if (!server) throw new AppError(404, 'Server config not found');

    res.json({
      id: server.id, name: server.name, host: server.host,
      webqueryPort: server.webqueryPort, useHttps: server.useHttps,
      sshPort: server.sshPort, hasSshCredentials: !!server.sshUsername,
      hasWebQuery: !!server.apiKey,
      enabled: server.enabled, createdAt: server.createdAt,
      botQueryName: server.botQueryName, hasBotIdentity: !!server.botApiKey,
      pingHost: server.pingHost,
      queryNickname: server.queryNickname,
      recordUserHistory: server.recordUserHistory,
      recordConnectionJournal: server.recordConnectionJournal,
    });
  } catch (err) { next(err); }
});

// Update server connection
serverRoutes.put('/:configId', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const id = Number.parseInt(String(req.params.configId));
    const data: any = {};

    const fields = ['name', 'host', 'webqueryPort', 'apiKey', 'useHttps', 'sshPort', 'sshUsername', 'sshPassword', 'enabled', 'botQueryName', 'pingHost', 'queryNickname', 'recordUserHistory', 'recordConnectionJournal'];
    if (req.body.recordUserHistory !== undefined && typeof req.body.recordUserHistory !== 'boolean') {
      throw new AppError(400, 'recordUserHistory must be a boolean');
    }
    if (req.body.recordConnectionJournal !== undefined && typeof req.body.recordConnectionJournal !== 'boolean') {
      throw new AppError(400, 'recordConnectionJournal must be a boolean');
    }
    for (const field of fields) {
      if (req.body[field] !== undefined) {
        // An explicit null (not the empty string the edit form sends for "leave
        // it as it is") removes the API key: the connection becomes one without
        // query access, which keeps the music bots and drops everything else.
        if (field === 'apiKey' && req.body.apiKey === null) {
          data.apiKey = null;
          continue;
        }
        // Don't overwrite API key, SSH username, or SSH password with empty
        // strings - the frontend never receives these back after saving them
        // (GET strips them to a hasSshCredentials/hasBotIdentity-style flag,
        // never the raw value), so its edit form always starts these fields
        // blank. Without this guard, saving any other field (e.g. rotating
        // the API key) silently wiped sshUsername/sshPassword on every save.
        if ((field === 'apiKey' || field === 'sshPassword' || field === 'sshUsername') && req.body[field] === '') continue;
        // H8: Encrypt sensitive fields
        if (field === 'apiKey' || field === 'sshPassword') {
          data[field] = encrypt(req.body[field]);
        } else {
          data[field] = req.body[field];
        }
      }
    }

    const before = await prisma.tsServerConfig.findUnique({ where: { id } });
    if (!before) throw new AppError(404, 'Server config not found');
    const server = await prisma.tsServerConfig.update({ where: { id }, data });

    // What actually changed, not what was sent: the edit form sends every field on
    // every save, and reconnecting every SSH session over an untouched host would
    // be needless. The two secrets are encrypted afresh each time, so one that was
    // sent counts as changed.
    const changed = new Set(Object.keys(data).filter((field) => field === 'apiKey' || field === 'sshPassword' || before[field] !== server[field]));

    // Another address can be another TeamSpeak server, where the same ban and
    // profile ids belong to someone else: bulk actions from before cannot be
    // taken back there.
    if (changed.has('host') || changed.has('webqueryPort')) await prisma.bulkUndo.deleteMany({ where: { serverConfigId: id } });

    // Pool clients (re-applying the nicknames), bot flows and their SSH
    // sessions, music bots, console listeners: whoever was built from the old
    // row hears about what changed - see ServerLifecycle.
    await lifecycle(req).updated(id, changed);

    res.json({ id: server.id, name: server.name });
  } catch (err) { next(err); }
});

// Delete server connection
serverRoutes.delete('/:configId', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const id = Number.parseInt(String(req.params.configId));
    // Read before the delete cascades them away: their cached data must not outlive the connection.
    const widgets = await prisma.widget.findMany({ where: { serverConfigId: id }, select: { token: true } });
    await prisma.tsServerConfig.delete({ where: { id } });
    await prisma.bulkUndo.deleteMany({ where: { serverConfigId: id } });

    // The flows, SSH sessions and music bots of the connection are still running in memory.
    await lifecycle(req).deleted(id);
    for (const { token } of widgets) widgetDataCache.delete(token);

    res.status(204).send();
  } catch (err) { next(err); }
});

/** What the forms need besides the values: what the app ships with, and the presets there are. */
const streamSettingsResponse = (values: StreamDefaults) => ({
  ...values,
  builtIn: builtInStreamDefaults(),
  presets: Object.entries(STREAM_PRESETS).map(([name, p]) => ({ name, ...p })),
});

// What the music bots of this connection stream with. Whoever runs its music bots may read it: the
// Video tab starts from these values. Changing them stays with the admin.
serverRoutes.get('/:configId/stream-settings', requireServerAccess(), requirePermission('music.manage'), async (req: Request, res: Response, next) => {
  try {
    res.json(streamSettingsResponse(await getStreamDefaults(req.app.locals.prisma, Number.parseInt(String(req.params.configId)))));
  } catch (err) { next(err); }
});

// Changes only the settings it names, so one change can go to every connection and leave what differs alone.
serverRoutes.put('/:configId/stream-settings', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const id = Number.parseInt(String(req.params.configId));
    const changes = parseStreamDefaults(req.body);
    if (!(await prisma.tsServerConfig.findUnique({ where: { id }, select: { id: true } }))) throw new AppError(404, 'Server config not found');
    const saved = await setStreamDefaults(prisma, id, changes);
    console.log(`[Settings] Streaming on connection ${id}: ${Object.entries(changes).map(([k, v]) => `${k}=${v}`).join(', ')}`);
    // A stream that is already running with nobody watching follows the new
    // value now, instead of at the next time someone leaves it.
    req.app.locals.voiceBotManager?.reevaluateVideoIdleStops();
    res.json(streamSettingsResponse(saved));
  } catch (err) { next(err); }
});

// Current query identity (whoami) - lets the UI show the actual live nickname
// rather than assuming it matches whatever's stored, since a fresh connection
// could still be running under TS's own default until the next reconnect.
// Only the admin pages (Query Console, Miscellaneous) show it, and it asks the
// TeamSpeak server on any connection id it is given, so it is admin-only.
serverRoutes.get('/:configId/identity', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const pool: ConnectionPool = req.app.locals.connectionPool;
    const client = pool.getClient(Number.parseInt(String(req.params.configId)));
    // whoami at sid=0 (no virtual server context) comes back mostly blank -
    // client_nickname included - so this needs a real virtual server context
    // the same way the Bot Identity provisioning flow already does.
    const sid = req.query.sid ? Number.parseInt(String(req.query.sid)) : 1;
    const result = await client.execute(sid, 'whoami');
    res.json(Array.isArray(result) ? result[0] : result);
  } catch (err) { next(err); }
});

// Rename this connection's own (shared/admin) query identity - distinct from
// the optional bot identity above, which only covers bot-flow actions. This
// is what a manual WebUI action (e.g. renaming a channel) shows as the actor
// in TS's own logs.
serverRoutes.put('/:configId/identity', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { nickname, sid } = req.body;
    if (!nickname) throw new AppError(400, 'A nickname is required');

    const id = Number.parseInt(String(req.params.configId));
    const pool: ConnectionPool = req.app.locals.connectionPool;
    // clientupdate at sid=0 (no virtual server context) fails with "invalid
    // serverID" - needs a real virtual server context, same as whoami above.
    await pool.getClient(id).execute(sid ?? 1, 'clientupdate', { client_nickname: nickname });

    const prisma = req.app.locals.prisma;
    await prisma.tsServerConfig.update({ where: { id }, data: { queryNickname: nickname } });

    res.json({ nickname });
  } catch (err) { next(err); }
});

// One message to the virtual servers the admin ticked, also across connections (#707): one by one
// under each connection's query login, so every server has its own result.
serverRoutes.post('/message', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { msg, targets } = parseServerMessage(req.body);
    const dryRun = isDryRun(req);
    const outcomes = await messageServers(req.app.locals.prisma, req.app.locals.connectionPool, targets, msg, dryRun);
    if (dryRun) sendPreview(res, outcomes);
    else sendBulk(res, outcomes);
  } catch (err) { next(err); }
});

// Test connection
serverRoutes.post('/:configId/test', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const server = await prisma.tsServerConfig.findUnique({
      where: { id: Number.parseInt(String(req.params.configId)) },
    });
    if (!server) throw new AppError(404, 'Server config not found');
    // Nothing to test over WebQuery: say so, rather than reporting a failed connection.
    if (!server.apiKey) throw new AppError(409, 'This connection has no WebQuery API key, so there is no query connection to test', undefined, 'NO_WEBQUERY');

    const apiKey = decryptOrNull(server.apiKey, `The WebQuery API key of server connection ${server.id}`, REENTER_ON_CONNECTION);
    if (apiKey === null) throw new AppError(409, `The stored API key ${UNDECRYPTABLE_HINT}. ${REENTER_ON_CONNECTION}`, undefined, 'UNDECRYPTABLE');

    const client = new WebQueryClient(server.host, server.webqueryPort, apiKey, server.useHttps);
    const result = await client.testConnection();
    client.destroy(); // Close the temporary TCP connection immediately

    res.json(result);
  } catch (err) { next(err); }
});

// Diagnose each way to the server (WebQuery, SSH, file-transfer port) on its own, with a cause per step.
serverRoutes.post('/:configId/diagnose', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const id = Number.parseInt(String(req.params.configId));
    const server = await prisma.tsServerConfig.findUnique({ where: { id } });
    if (!server) throw new AppError(404, 'Server config not found');

    const apiKey = server.apiKey ? decryptOrNull(server.apiKey, `The WebQuery API key of server connection ${id}`, REENTER_ON_CONNECTION) : null;
    const hasSsh = Boolean(server.sshUsername && server.sshPassword && server.sshPort);
    const sshPassword = hasSsh ? decryptOrNull(server.sshPassword!, `The SSH password of server connection ${id}`, REENTER_ON_CONNECTION) : null;
    const engine: BotEngine | undefined = req.app.locals.botEngine;

    res.json(await diagnoseConnection({
      host: server.host,
      useHttps: server.useHttps,
      webqueryPort: server.webqueryPort,
      apiKey,
      apiKeyProblem: server.apiKey && apiKey === null ? `The stored API key ${UNDECRYPTABLE_HINT}. ${REENTER_ON_CONNECTION}` : undefined,
      ssh: hasSsh && sshPassword !== null ? { port: server.sshPort!, username: server.sshUsername!, password: sshPassword } : null,
      sshProblem: hasSsh && sshPassword === null ? `The stored SSH password ${UNDECRYPTABLE_HINT}. ${REENTER_ON_CONNECTION}` : undefined,
      voicePorts: await musicBotVoicePorts(prisma, id),
    }, engine?.getEventBridge().liveClient(id)));
  } catch (err) { next(err); }
});

// The same diagnosis for the values in the connection form, without saving them (and so without a change-log row).
serverRoutes.post('/diagnose', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const b = req.body as Partial<DiagnosisRequest>;
    const host = typeof b.host === 'string' ? b.host.trim() : '';
    const webqueryPort = Number(b.webqueryPort);
    const sshPort = Number(b.sshPort);
    const isPort = (p: number) => Number.isInteger(p) && p > 0 && p < 65536;
    if (!host || !isPort(webqueryPort) || !isPort(sshPort)) throw new AppError(400, 'host, webqueryPort and sshPort are required');
    const text = (v: unknown) => (typeof v === 'string' ? v : '');

    const prisma = req.app.locals.prisma;
    const configId = b.configId === undefined ? undefined : Number(b.configId);
    const stored = configId ? await prisma.tsServerConfig.findUnique({ where: { id: configId } }) : null;
    if (configId && !stored) throw new AppError(404, 'Server config not found');
    // A stored secret is only sent to the host it was stored for, never to a host typed into the form.
    const sameHost = !!stored && stored.host.toLowerCase() === host.toLowerCase();
    const storedSecret = (value: string | null, what: string) => {
      if (!sameHost || !value) return { value: null as string | null };
      const plain = decryptOrNull(value, `${what} of server connection ${configId}`, REENTER_ON_CONNECTION);
      return plain === null ? { value: null, problem: `${what} ${UNDECRYPTABLE_HINT}. ${REENTER_ON_CONNECTION}` } : { value: plain };
    };

    // Blank fields of an existing connection mean "keep the stored value", the way saving the form treats them.
    const key = b.apiKey === null ? { value: null } : text(b.apiKey) ? { value: text(b.apiKey) } : storedSecret(stored?.apiKey ?? null, 'The stored API key');
    const sshUsername = text(b.sshUsername) || (sameHost ? stored?.sshUsername ?? '' : '');
    const password = text(b.sshPassword) ? { value: text(b.sshPassword) } : storedSecret(stored?.sshPassword ?? null, 'The stored SSH password');
    const unchangedSsh = sameHost && !text(b.sshPassword) && sshUsername === stored?.sshUsername && sshPort === stored?.sshPort;
    const engine: BotEngine | undefined = req.app.locals.botEngine;

    res.json(await diagnoseConnection({
      host,
      useHttps: b.useHttps === true,
      webqueryPort,
      apiKey: key.value,
      apiKeyProblem: (key as { problem?: string }).problem,
      ssh: sshUsername && password.value !== null ? { port: sshPort, username: sshUsername, password: password.value } : null,
      sshProblem: sshUsername ? (password as { problem?: string }).problem : undefined,
      voicePorts: sameHost ? await musicBotVoicePorts(prisma, configId!) : [],
    }, unchangedSsh ? engine?.getEventBridge().liveClient(configId!) : undefined));
  } catch (err) { next(err); }
});

async function musicBotVoicePorts(prisma: any, serverConfigId: number): Promise<number[]> {
  const bots: { voicePort: number }[] = await prisma.musicBot.findMany({ where: { serverConfigId }, select: { voicePort: true } });
  return bots.map((b) => b.voicePort);
}

// Provision a separate, dedicated ServerQuery identity used only for bot-flow
// actions, so they're attributed to their own name in TS's own logs/notifications
// instead of the same "admin" identity every manual WebUI action already uses.
// Entirely optional - bot flows work exactly as before (via the main connection)
// on any server this is never run for.
serverRoutes.post('/:configId/bot-identity', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { name } = req.body;
    if (!name) throw new AppError(400, 'A display name is required');

    const id = Number.parseInt(String(req.params.configId));
    const prisma = req.app.locals.prisma;
    const server = await prisma.tsServerConfig.findUnique({ where: { id } });
    if (!server) throw new AppError(404, 'Server config not found');

    const pool: ConnectionPool = req.app.locals.connectionPool;
    const adminClient = pool.getClient(id);

    // WebQuery always returns numeric fields as strings - kept as-is here
    // since it's only ever fed back into other WebQuery calls, until the
    // final Prisma write below, which needs a real Int.
    let cldbid: number | string | undefined = server.botCldbid ?? undefined;

    if (cldbid) {
      // Already provisioned (this call is a reissue, e.g. to pick up a scope
      // fix) - the underlying ServerQuery login already exists and is
      // already in the right server groups, so skip straight to minting a
      // fresh key for it.
    } else if (server.botApiKey && server.botQueryName) {
      // Provisioned before botCldbid existed - look up the same login by the
      // name it was actually created with rather than creating a duplicate.
      const existing = await adminClient.executePost(0, 'queryloginlist', { pattern: server.botQueryName });
      cldbid = existing?.[0]?.cldbid;
      if (!cldbid) throw new AppError(502, 'Could not find the existing bot identity to reissue its key');
    } else {
      // First-time provisioning. A fresh query login starts in whatever
      // default group new ServerQuery clients get (usually little to no
      // permissions) - without this, every bot-flow action would fail with
      // "insufficient client permissions". Mirror whatever server group(s)
      // the admin identity itself is in, so the new identity can do
      // everything a bot flow could already do before.
      const whoami = await adminClient.execute(1, 'whoami');
      const adminCldbid = whoami?.[0]?.client_database_id;
      const adminGroups = adminCldbid ? await adminClient.execute(1, 'servergroupsbyclientid', { cldbid: adminCldbid }) : [];

      const loginResult = await adminClient.executePost(0, 'queryloginadd', { client_login_name: name });
      cldbid = loginResult?.[0]?.cldbid;
      if (!cldbid) throw new AppError(502, 'TeamSpeak did not return a client database ID for the new query login');

      for (const group of adminGroups ?? []) {
        if (!group.sgid) continue;
        try {
          await adminClient.executePost(1, 'servergroupaddclient', { sgid: group.sgid, cldbid });
        } catch (err: any) {
          console.warn(`[servers.routes] Failed to add new bot identity (cldbid=${cldbid}) to server group ${group.sgid}: ${err.message}`);
        }
      }
    }

    // scope=manage, not just write - write turned out to be too narrow for
    // plenty of ordinary bot-flow actions (e.g. plain info reads like
    // `serverinfo` failed with "out of scope"), so it didn't actually have
    // "the same permissions as the main connection" as intended. The
    // official TeamSpeak quickstart's own example API key uses scope=manage
    // for exactly this kind of general-purpose use.
    const keyResult = await adminClient.executePost(0, 'apikeyadd', { scope: 'manage', lifetime: 0, cldbid });
    const apikey = keyResult?.[0]?.apikey;
    if (!apikey) throw new AppError(502, 'TeamSpeak did not return an API key for the new query login');

    await prisma.tsServerConfig.update({
      where: { id },
      data: { botQueryName: name, botApiKey: encrypt(apikey), botCldbid: Number(cldbid) },
    });

    await pool.refreshBotClient(id);

    res.status(201).json({ name });
  } catch (err) { next(err); }
});
