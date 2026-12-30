import { randomUUID } from 'node:crypto';
import express, { type Express, type Router } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import { errorHandler } from './middleware/error-handler.js';
import { authMiddleware } from './middleware/auth.js';
import { requestTimeout } from './middleware/request-timeout.js';
import { ipBanMiddleware } from './middleware/ip-ban.js';
import { webhookIngress } from './middleware/webhook-ingress.js';
import { authRoutes } from './routes/auth.routes.js';
import { oidcAuthRoutes } from './routes/oidc-auth.routes.js';
import { serverRoutes } from './routes/servers.routes.js';
import { virtualServerRoutes } from './routes/virtual-servers.routes.js';
import { bulkBackupRoutes } from './routes/bulk-backup.routes.js';
import { channelRoutes } from './routes/channels.routes.js';
import { clientRoutes } from './routes/clients.routes.js';
import { serverGroupRoutes } from './routes/server-groups.routes.js';
import { temporaryGroupRoutes } from './routes/temporary-groups.routes.js';
import { supportQueueRoutes } from './routes/support-queue.routes.js';
import { globalVariableRoutes } from './routes/global-variables.routes.js';
import { botSecretRoutes } from './routes/bot-secrets.routes.js';
import { raidProtectionRoutes } from './routes/raid-protection.routes.js';
import { rankSystemRoutes } from './routes/rank-system.routes.js';
import { portalErrors, portalRoutes } from './routes/portal.routes.js';
import { portalAdminRoutes } from './routes/portal-admin.routes.js';
import { channelGroupRoutes } from './routes/channel-groups.routes.js';
import { permissionRoutes } from './routes/permissions.routes.js';
import { banRoutes } from './routes/bans.routes.js';
import { moderationRoutes } from './routes/moderation.routes.js';
import { ticketRoutes } from './routes/tickets.routes.js';
import { tokenRoutes } from './routes/tokens.routes.js';
import { fileRoutes } from './routes/files.routes.js';
import { fileDownloadRoutes } from './routes/file-downloads.routes.js';
import { iconRoutes } from './routes/icons.routes.js';
import { avatarRoutes } from './routes/avatars.routes.js';
import { messageRoutes } from './routes/messages.routes.js';
import { logRoutes } from './routes/logs.routes.js';
import { consoleRoutes } from './routes/console.routes.js';
import { instanceRoutes } from './routes/instance.routes.js';
import { dashboardOverviewRoutes, dashboardRoutes } from './routes/dashboard.routes.js';
import { statisticsRoutes } from './routes/statistics.routes.js';
import { botRoutes } from './routes/bots.routes.js';
import { userTemplateRoutes } from './routes/user-templates.routes.js';
import { flowApprovalRoutes } from './routes/flow-approvals.routes.js';
import { userRoutes } from './routes/users.routes.js';
import { userAvatarRoutes } from './routes/user-avatars.routes.js';
import { userSettingsRoutes } from './routes/user-settings.routes.js';
import { telegramRoutes } from './routes/telegram.routes.js';
import { musicBotRoutes } from './routes/music-bots.routes.js';
import { musicLibraryRoutes } from './routes/music-library.routes.js';
import { playlistRoutes } from './routes/playlists.routes.js';
import { radioStationRoutes } from './routes/radio-stations.routes.js';
import { radioLibraryRoutes } from './routes/radio-library.routes.js';
import { musicRequestRoutes } from './routes/music-requests.routes.js';
import { commandPermissionRoutes } from './routes/command-permissions.routes.js';
import { musicBlocklistRoutes } from './routes/music-blocklist.routes.js';
import { widgetPublicRoutes } from './routes/widget-public.routes.js';
import { widgetRoutes } from './routes/widget.routes.js';
import { setupRoutes } from './routes/setup.routes.js';
import { publicConfigRoutes } from './routes/public-config.routes.js';
import { settingsRoutes } from './routes/settings.routes.js';
import { systemRoutes } from './routes/system.routes.js';
import { isReady } from './utils/system-status.js';
import { updateCheckRoutes } from './routes/update-check.routes.js';
import { ytCookieCheckRoutes } from './routes/yt-cookie-check.routes.js';
import { requireServerAccess } from './middleware/server-access.js';
import { requireRole } from './middleware/rbac.js';
import { adminExcept, SIGNED_IN, type OpenRoute } from './middleware/access-policy.js';
import { connectionJournalRoutes } from './routes/connection-journal.routes.js';
import { roleRoutes } from './routes/roles.routes.js';
import { changeLogRoutes } from './routes/change-log.routes.js';
import { backupRoutes, backupDownloadRoutes } from './routes/backups.routes.js';
import { bulkUndoRoutes } from './routes/bulk-undo.routes.js';
import { changeLogMiddleware } from './middleware/change-log.js';
import { recordRateLimitHit } from './utils/connection-journal.js';

/** Self-service portal requests per address and 15 minutes: sign-in steps, and token refreshes on their own. */
export const PORTAL_SIGN_IN_LIMIT = 20;
export const PORTAL_REFRESH_LIMIT = 120;

/** Lets an open page notice that another backend process answers now. Random, because anyone may read it. */
const BOOT_ID = randomUUID();

export function createApp(): Express {
  const app = express();

  // How many proxies (nginx, Coolify's Traefik, a CDN, ...) stand between the
  // visitor and this process decides which X-Forwarded-For entry is believed -
  // one hop unless TRUST_PROXY says otherwise. It sets req.ip, which the login
  // rate limit below keys on.
  app.set('trust proxy', config.trustProxy.value);

  app.use(requestTimeout);
  app.use(helmet());
  app.use(cors({ origin: config.frontendUrl, credentials: true }));
  // A banned address is turned away before anything else is read or parsed - after CORS, so
  // the browser of a banned visitor can still read the answer.
  app.use(ipBanMiddleware);

  // Bot webhook route (unauthenticated — called by external systems). In front of the app-wide
  // JSON parser: its own rate limits and body size limit run before any body is read.
  app.all('/api/bots/webhook/*path', ...webhookIngress(), (req, res) => {
    const engine = req.app.locals.botEngine;
    if (!engine) return res.status(503).json({ error: 'Bot engine not running' });
    return engine.handleWebhookRequest(req, res); // a rejection goes to the error handler
  });

  app.use(express.json({ limit: '10mb' }));

  // Health check
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString(), bootId: BOOT_ID });
  });

  // Ready to work: the database answers and the flow engine runs. The container's healthcheck asks
  // this. Open like the health check, so it does not say what is missing; the System page does.
  app.get('/api/ready', async (req, res) => {
    const ready = await isReady(req.app.locals.prisma, req.app.locals.botEngine);
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not ready' });
  });

  // H1: Rate limiting on auth endpoints
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 15,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many attempts, please try again later' },
    // The default answer, plus a row in the connection journal (one per address
    // and minute, however many requests the limit keeps turning away).
    handler: (req, res, _next, options) => {
      recordRateLimitHit(req, req.originalUrl.startsWith('/api/auth/refresh') ? 'refresh-limit' : 'login-limit');
      res.status(options.statusCode).send(options.message);
    },
  });
  app.use('/api/auth/login', authLimiter);
  app.use('/api/auth/refresh', authLimiter);

  // Public routes
  app.use('/api/setup', setupRoutes);
  app.use('/api/public-config', publicConfigRoutes);
  // The account routes in here (password, 2FA, language) sign the caller in themselves, so the
  // change log is mounted in front of them as well; it reads the user once the response is out.
  app.use('/api/auth', changeLogMiddleware);
  app.use('/api/auth', authRoutes);
  app.use('/api/auth/oidc', oidcAuthRoutes);

  // Public widget routes (unauthenticated — embeddable on external sites)
  app.use('/api/widget', widgetPublicRoutes);

  // Self-service portal for TeamSpeak users (roadmap #28/#29): its own sign-in and tokens, never accepted
  // by authMiddleware (see utils/portal-auth.ts). Sign-in attempts and token refreshes are limited per
  // address, each on its own (stage 2, his decision 7): many signed-in users behind one address (mobile
  // network, LAN party) refresh about every 15 minutes and must not use up the sign-in attempts. The
  // per-identity limit sits in utils/portal-codes.ts.
  const portalLimit = (max: number) => rateLimit({
    windowMs: 15 * 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many attempts, please try again later' },
  });
  app.use('/api/portal/login', portalLimit(PORTAL_SIGN_IN_LIMIT));
  app.use('/api/portal/auth', portalLimit(PORTAL_REFRESH_LIMIT));
  app.use('/api/portal', portalRoutes, portalErrors);

  // One-time file download links (unauthenticated — the link itself is the
  // credential, see file-downloads.routes.ts)
  app.use('/api/file-downloads', fileDownloadRoutes);
  // Same for backup downloads (see backups.routes.ts)
  app.use('/api/backup-downloads', backupDownloadRoutes);  // Protected routes
  app.use('/api', authMiddleware);
  // Records every writing request a web user makes (R6). This mount covers all
  // of them behind the login check, before the route handlers, so no handler has
  // to be touched (the /api/auth one above covers the account routes); see
  // middleware/change-log.ts for the fail-closed vs. after-the-fact split and
  // middleware/change-log-policy.ts for what counts.
  app.use('/api', changeLogMiddleware);
  app.use('/api/servers', serverRoutes);

  // H9: Server access control on all :configId routes, then the permission gate: every mount below
  // is admin-only except for the requests listed with it, each for the roles holding the permission
  // it names (as the admin set the roles up, utils/role-table.ts). That list is all a non-admin can reach on that
  // mount - a route added to a router later stays admin-only until it is opened here (see
  // middleware/access-policy.ts; access-matrix.test.ts pins the result for every route and role).
  // A trailing '/*' is used only where a whole router belongs to one permission.
  const serverAccess = requireServerAccess();
  const serverScoped = (path: string, router: Router, open: readonly OpenRoute[] = []) =>
    app.use(`/api/servers/:configId/${path}`, serverAccess, adminExcept(open), router);

  // Creating, starting, stopping, deleting, snapshots and the permission reset stay admin-only.
  serverScoped('virtual-servers', virtualServerRoutes, [
    { method: 'GET', path: '/', permission: 'server.view' },
    { method: 'GET', path: '/:sid/info', permission: 'vserver.edit' },
    { method: 'PUT', path: '/:sid', permission: 'vserver.edit' },
    { method: 'GET', path: '/:sid/connection-info', permission: 'vserver.edit' },
  ]);
  serverScoped('vs/:sid/channels', channelRoutes, [
    { method: 'GET', path: '/', permission: 'server.view' },
    { method: 'GET', path: '/:cid', permission: 'channels.edit' },
    { method: 'POST', path: '/', permission: 'channels.edit' },
    { method: 'PUT', path: '/:cid', permission: 'channels.edit' },
    { method: 'POST', path: '/:cid/move', permission: 'channels.edit' },
    { method: 'DELETE', path: '/:cid', permission: 'channels.delete' },
    { method: '*', path: '/:cid/permissions', permission: 'permissions.edit' },
    { method: '*', path: '/:cid/clients/:cldbid/permissions', permission: 'permissions.edit' },
  ]);
  serverScoped('vs/:sid/clients', clientRoutes, [
    { method: 'GET', path: '/', permission: 'server.view' },
    { method: 'POST', path: '/:clid/poke', permission: 'clients.message' },
    { method: 'POST', path: '/:clid/message', permission: 'clients.message' },
    { method: 'POST', path: '/:clid/move', permission: 'clients.move' },
    { method: 'POST', path: '/bulk/move', permission: 'clients.move' },
    { method: 'POST', path: '/:clid/kick', permission: 'clients.kick' },
    { method: 'POST', path: '/bulk/kick', permission: 'clients.kick' },
    { method: 'POST', path: '/:clid/ban', permission: 'clients.ban' },
    { method: 'POST', path: '/bulk/ban', permission: 'clients.ban' },
    { method: 'GET', path: '/:clid', permission: 'clients.manage' },
    { method: 'GET', path: '/:clid/groups', permission: 'clients.manage' },
    { method: 'POST', path: '/bulk/describe', permission: 'clients.manage' },
    { method: '*', path: '/:cldbid/permissions', permission: 'permissions.edit' },
    { method: '*', path: '/database/*', permission: 'clients.database' },
  ]);
  serverScoped('vs/:sid/server-groups', serverGroupRoutes, [
    { method: 'GET', path: '/', permission: 'groups.view' },
    { method: 'GET', path: '/protected', permission: 'groups.view' }, // marking a group protected stays admin-only
    { method: 'POST', path: '/', permission: 'groups.edit' },
    { method: 'PUT', path: '/:sgid', permission: 'groups.edit' },
    { method: 'DELETE', path: '/:sgid', permission: 'groups.edit' },
    { method: 'POST', path: '/:sgid/copy', permission: 'groups.edit' },
    { method: 'GET', path: '/:sgid/members', permission: 'groups.members' },
    { method: 'POST', path: '/:sgid/members', permission: 'groups.members' },
    { method: 'DELETE', path: '/:sgid/members/:cldbid', permission: 'groups.members' },
    { method: '*', path: '/:sgid/permissions', permission: 'permissions.edit' },
  ]);
  // Temporary memberships (R13): the same right as giving a group for good.
  serverScoped('vs/:sid/temporary-groups', temporaryGroupRoutes, [
    { method: 'GET', path: '/', permission: 'groups.members' },
    { method: 'POST', path: '/', permission: 'groups.members' },
    { method: 'PUT', path: '/:id', permission: 'groups.members' },
    { method: 'POST', path: '/:id/permanent', permission: 'groups.members' },
    { method: 'POST', path: '/:id/revoke', permission: 'groups.members' },
  ]);
  // Support queue (R14): seen like the client list, acted on like moving a client; set up by admins only.
  // Global flow variables (#42): the same right as the flows that use them.
  serverScoped('vs/:sid/global-variables', globalVariableRoutes, [{ method: '*', path: '/*', permission: 'bots.manage' }]);
  // Secrets bot flows send out ({{secret.name}}): an own right, admin-only by default.
  serverScoped('vs/:sid/bot-secrets', botSecretRoutes, [{ method: '*', path: '/*', permission: 'secrets.manage' }]);
  serverScoped('vs/:sid/support-queue', supportQueueRoutes, [
    { method: 'GET', path: '/queues', permission: 'server.view' },
    { method: 'GET', path: '/history', permission: 'server.view' },
    { method: 'GET', path: '/queues/:queueId/history', permission: 'server.view' },
    { method: 'POST', path: '/cases/:id/take', permission: 'clients.move' },
    { method: 'POST', path: '/cases/:id/bring-back', permission: 'clients.move' },
    { method: 'POST', path: '/cases/:id/remove', permission: 'clients.move' },
    { method: 'POST', path: '/cases/:id/close', permission: 'clients.move' },
  ]);
  // Raid protection (R15): seen like kicking a client; switched on and set up by admins only.
  // Self-service portal setup and linked identities: admin-only.
  serverScoped('vs/:sid/portal', portalAdminRoutes);
  serverScoped('vs/:sid/raid-protection', raidProtectionRoutes, [
    { method: 'GET', path: '/', permission: 'clients.kick' },
    { method: 'GET', path: '/incidents', permission: 'clients.kick' },
    { method: 'GET', path: '/incidents/:id', permission: 'clients.kick' },
    { method: 'POST', path: '/stop', permission: 'clients.kick' },
  ]);
  // Rank system (roadmap #38/#39): it gives server groups, so its own escalating permission.
  serverScoped('vs/:sid/ranks', rankSystemRoutes, [
    { method: 'GET', path: '/', permission: 'ranks.manage' },
    { method: 'PUT', path: '/', permission: 'ranks.manage' },
    { method: 'GET', path: '/flow-import', permission: 'ranks.manage' },
    { method: 'POST', path: '/flow-import', permission: 'ranks.manage' },
    { method: 'GET', path: '/members', permission: 'ranks.manage' },
    { method: 'GET', path: '/members/:cldbid/history', permission: 'ranks.manage' },
    { method: 'POST', path: '/members/:cldbid/adjust', permission: 'ranks.manage' },
    { method: 'GET', path: '/export', permission: 'ranks.manage' },
    { method: 'POST', path: '/import/preview', permission: 'ranks.manage' },
    { method: 'POST', path: '/import', permission: 'ranks.manage' },
  ]);
  serverScoped('vs/:sid/channel-groups', channelGroupRoutes, [
    { method: 'GET', path: '/', permission: 'groups.members' },
    { method: 'GET', path: '/:cgid/clients', permission: 'groups.members' },
    { method: 'GET', path: '/by-client/:cldbid', permission: 'groups.members' },
    { method: 'POST', path: '/:cgid/assign', permission: 'groups.members' },
    { method: 'POST', path: '/', permission: 'groups.edit' },
    { method: 'PUT', path: '/:cgid', permission: 'groups.edit' },
    { method: 'DELETE', path: '/:cgid', permission: 'groups.edit' },
    { method: '*', path: '/:cgid/permissions', permission: 'permissions.edit' },
  ]);
  // The automatic groups (servergroupautoaddperm) act on every virtual server of the instance: admin-only.
  serverScoped('vs/:sid/permissions', permissionRoutes, [
    { method: 'GET', path: '/', permission: 'permissions.edit' },
    { method: 'GET', path: '/find', permission: 'permissions.edit' },
    { method: 'GET', path: '/overview/:cldbid', permission: 'permissions.edit' },
    { method: 'GET', path: '/explain', permission: 'permissions.edit' },
    { method: 'POST', path: '/explain-whatif', permission: 'permissions.edit' },
  ]);
  serverScoped('vs/:sid/bans', banRoutes, [
    { method: 'GET', path: '/', permission: 'bans.view' },
    { method: 'POST', path: '/', permission: 'bans.manage' },
    { method: 'DELETE', path: '/', permission: 'bans.manage' },
    { method: 'DELETE', path: '/:banid', permission: 'bans.manage' },
  ]);
  // A deletion dialog's backup step (R9): whoever may delete may see the last backup and take a before-bulk one.
  serverScoped('vs/:sid/bulk-backup', bulkBackupRoutes, [
    { method: '*', path: '/groups', permission: 'groups.edit' },
    { method: '*', path: '/channels', permission: 'channels.delete' },
    { method: '*', path: '/profiles', permission: 'clients.database' },
  ]);
  // Taking a bulk action back (R9 stage 4): the right of the action itself, and only its own user or an admin - checked in the route, which knows the action.
  serverScoped('vs/:sid/bulk-undo', bulkUndoRoutes, [
    { method: 'GET', path: '/', permission: SIGNED_IN },
    { method: 'POST', path: '/:id', permission: SIGNED_IN },
  ]);
  serverScoped('vs/:sid/tokens', tokenRoutes, [{ method: '*', path: '/*', permission: 'tokens.manage' }]);
  serverScoped('vs/:sid/files', fileRoutes, [{ method: '*', path: '/*', permission: 'files.manage' }]);
  serverScoped('vs/:sid/avatars', avatarRoutes, [
    { method: 'GET', path: '/', permission: 'server.view' },
    { method: 'GET', path: '/:hash/image', permission: 'server.view' },
    { method: 'DELETE', path: '/:cldbid', permission: 'clients.avatars' },
  ]);
  serverScoped('vs/:sid/icons', iconRoutes, [
    { method: 'GET', path: '/', permission: 'server.view' },
    { method: 'GET', path: '/usage', permission: 'server.view' },
    { method: 'GET', path: '/:iconId/image', permission: 'server.view' },
    { method: 'POST', path: '/', permission: 'icons.manage' },
    { method: 'POST', path: '/bulk/delete', permission: 'icons.manage' },
    { method: 'DELETE', path: '/:iconId', permission: 'icons.manage' },
  ]);
  // Moderation (#703). Deleting anything and the settings (which groups are punishments) stay admin-only.
  serverScoped('vs/:sid/moderation', moderationRoutes, [
    { method: 'GET', path: '/cases', permission: 'moderation.view' },
    { method: 'GET', path: '/cases/:id', permission: 'moderation.view' },
    { method: 'GET', path: '/file', permission: 'moderation.view' },
    { method: 'GET', path: '/clients', permission: 'moderation.view' },
    { method: 'GET', path: '/assignees', permission: 'moderation.manage' },
    { method: 'GET', path: '/punishment-groups', permission: 'moderation.manage' },
    { method: 'GET', path: '/notice', permission: 'moderation.manage' },
    { method: 'POST', path: '/suggestion/apply', permission: 'moderation.manage' },
    { method: 'POST', path: '/suggestion/dismiss', permission: 'moderation.manage' },
    { method: 'POST', path: '/cases', permission: 'moderation.manage' },
    { method: 'PUT', path: '/cases/:id', permission: 'moderation.manage' },
    { method: 'POST', path: '/cases/:id/close', permission: 'moderation.manage' },
    { method: 'POST', path: '/cases/:id/reopen', permission: 'moderation.manage' },
    { method: 'POST', path: '/cases/:id/notes', permission: 'moderation.manage' },
    { method: 'POST', path: '/cases/:id/punishments', permission: 'moderation.manage' },
    { method: 'POST', path: '/cases/:id/punishments/:punishmentId/revoke', permission: 'moderation.manage' },
    { method: 'POST', path: '/notes', permission: 'moderation.manage' },
    { method: 'POST', path: '/warnings', permission: 'moderation.manage' },
    { method: 'POST', path: '/warnings/:id/lift', permission: 'moderation.manage' },
  ]);
  // Support tickets of the self-service portal (#706). Deleting one stays admin-only.
  serverScoped('vs/:sid/tickets', ticketRoutes, [
    { method: 'GET', path: '/', permission: 'tickets.manage' },
    { method: 'GET', path: '/count', permission: 'tickets.manage' },
    { method: 'GET', path: '/:id', permission: 'tickets.manage' },
    { method: 'POST', path: '/:id/messages', permission: 'tickets.manage' },
    { method: 'POST', path: '/:id/close', permission: 'tickets.manage' },
  ]);
  serverScoped('vs/:sid/messages', messageRoutes, [{ method: '*', path: '/*', permission: 'messages.manage' }]);
  // The server log carries client IP addresses and every admin's actions: admin-only.
  serverScoped('vs/:sid/logs', logRoutes);
  serverScoped('console', consoleRoutes);
  serverScoped('instance', instanceRoutes);
  serverScoped('command-permissions', commandPermissionRoutes, [{ method: 'GET', path: '/', permission: 'music.manage' }]);
  serverScoped('music-blocklist', musicBlocklistRoutes, [{ method: 'GET', path: '/', permission: 'music.manage' }]);
  serverScoped('dashboard-overview', dashboardOverviewRoutes, [{ method: 'GET', path: '/', permission: 'server.view' }]);
  serverScoped('vs/:sid/dashboard', dashboardRoutes, [
    { method: 'GET', path: '/', permission: 'server.view' },
    { method: 'GET', path: '/bandwidth-history', permission: 'server.view' },
    { method: 'GET', path: '/user-history', permission: 'server.view' },
    // Names the members of server groups: the same right that shows group icons in the channel tree.
    { method: 'GET', path: '/online-groups', permission: 'groups.view' },
    { method: '*', path: '/online-filter', permission: 'vserver.edit' },
  ]);
  // The statistics page also reads the instance's host information, so it stays admin-only as a whole.
  serverScoped('vs/:sid/statistics', statisticsRoutes);
  // The Music Bots page's own routers: all of it is music.manage (each router checks that as well).
  serverScoped('music-library', musicLibraryRoutes, [{ method: '*', path: '/*', permission: 'music.manage' }]);
  serverScoped('radio-stations', radioStationRoutes, [{ method: '*', path: '/*', permission: 'music.manage' }]);
  serverScoped('music-requests', musicRequestRoutes, [{ method: 'GET', path: '/', permission: 'music.manage' }]);

  // Approvals flows ask for (#49): bots.approve, not bots.manage - whoever decides need not edit flows. Before /api/bots, whose /:botId would take the path.
  app.use('/api/bots/approvals', adminExcept([
    { method: 'GET', path: '/', permission: 'bots.approve' },
    { method: 'POST', path: '/:id/decide', permission: 'bots.approve' },
  ]), flowApprovalRoutes);
  // Not under :configId, same rule: admin-only except what is listed.
  app.use('/api/bots', adminExcept([
    { method: 'GET', path: '/', permission: 'server.view' }, // the flow list on the Dashboard
    { method: 'POST', path: '/', permission: 'bots.manage' },
    { method: 'GET', path: '/:botId', permission: 'bots.manage' },
    { method: 'PUT', path: '/:botId', permission: 'bots.manage' },
    { method: 'DELETE', path: '/:botId', permission: 'bots.manage' },
    { method: 'POST', path: '/:botId/enable', permission: 'bots.manage' },
    { method: 'POST', path: '/:botId/disable', permission: 'bots.manage' },
    { method: 'GET', path: '/:botId/executions', permission: 'bots.manage' },
    { method: 'GET', path: '/:botId/metrics', permission: 'bots.manage' },
    { method: 'GET', path: '/:botId/executions/:execId/logs', permission: 'bots.manage' },
    { method: 'POST', path: '/:botId/executions/:execId/cancel', permission: 'bots.manage' },
    { method: 'POST', path: '/:botId/executions/:execId/rerun', permission: 'bots.manage' },
    { method: 'POST', path: '/:botId/test', permission: 'bots.manage' },
    { method: 'GET', path: '/:botId/export', permission: 'bots.manage' },
    // Another virtual server is admin only, checked in the route (like an import).
    { method: 'POST', path: '/:botId/duplicate', permission: 'bots.manage' },
    { method: 'GET', path: '/:botId/versions', permission: 'bots.manage' },
    { method: 'GET', path: '/:botId/versions/:versionId', permission: 'bots.manage' },
    { method: 'PATCH', path: '/:botId/versions/:versionId', permission: 'bots.manage' },
    { method: 'POST', path: '/:botId/versions/:versionId/restore', permission: 'bots.manage' },
    // POST /import is not listed: admin only.
  ]), botRoutes);
  // The template library (#556), for the whole instance. Replace/delete: creator or admin, checked in the route.
  // POST /flows/file (a file into the library) is not listed: admin only, like an import.
  app.use('/api/user-templates', adminExcept([
    { method: 'GET', path: '/flows', permission: 'bots.manage' },
    { method: 'GET', path: '/flows/:id', permission: 'bots.manage' },
    { method: 'POST', path: '/flows', permission: 'bots.manage' },
    { method: 'DELETE', path: '/flows/:id', permission: 'bots.manage' },
    // Groups and channels (#714): the routes also ask for permissions.edit, and for access to the server when saving.
    ...([['/server-groups', 'groups.edit'], ['/channel-groups', 'groups.edit'], ['/channels', 'channels.edit']] as const).flatMap(([path, permission]): OpenRoute[] => [
      { method: 'GET', path, permission }, { method: 'POST', path, permission },
      { method: 'GET', path: `${path}/:id`, permission }, { method: 'DELETE', path: `${path}/:id`, permission },
    ]),
  ]), userTemplateRoutes);
  app.use('/api/users', userRoutes);
  // The profile pictures: every signed-in user may see them, changing them is under /api/auth (own) and /api/users.
  app.use('/api/user-avatars', adminExcept([{ method: 'GET', path: '/:userId/:version', permission: SIGNED_IN }]), userAvatarRoutes);
  // A user's own settings (dashboard layout, ...): every role, but only ever the caller's rows.
  app.use('/api/user-settings', adminExcept([
    { method: 'GET', path: '/', permission: SIGNED_IN },
    { method: 'PUT', path: '/:key', permission: SIGNED_IN },
    { method: 'DELETE', path: '/:key', permission: SIGNED_IN },
  ]), userSettingsRoutes);
  app.use('/api/music-bots', musicBotRoutes);
  // The shared radio station library (#553): every connection's, so not under :configId. Same right as a server's stations.
  app.use('/api/radio-library', adminExcept([{ method: '*', path: '/*', permission: 'music.manage' }]), radioLibraryRoutes);
  app.use('/api/playlists', playlistRoutes);
  // Embed widgets and public server pages (#555): not under :configId, the router checks the virtual server per widget.
  app.use('/api/widgets', adminExcept([{ method: '*', path: '/*', permission: 'widgets.manage' }]), widgetRoutes);
  app.use('/api/settings', adminExcept([
    { method: 'GET', path: '/webgui-theme', permission: SIGNED_IN },
    { method: 'GET', path: '/webgui-base-theme', permission: SIGNED_IN },
    { method: 'GET', path: '/webgui-design', permission: SIGNED_IN },
  ]), settingsRoutes);
  // The Telegram bot: settings and links are the admin's; a user's own link is every signed-in user's, the code needs telegram.use.
  app.use('/api/telegram', adminExcept([
    { method: 'GET', path: '/me', permission: SIGNED_IN },
    { method: 'DELETE', path: '/me', permission: SIGNED_IN },
    { method: 'POST', path: '/me/code', permission: 'telegram.use' },
  ]), telegramRoutes);
  app.use('/api/connection-journal', requireRole('admin'), connectionJournalRoutes);
  app.use('/api/system', requireRole('admin'), systemRoutes);
  app.use('/api/roles', requireRole('admin'), roleRoutes);
  app.use('/api/backups', requireRole('admin'), backupRoutes);
  app.use('/api/change-log', requireRole('admin'), changeLogRoutes);  // The banners in the layout read the cached results for every role; forcing a fresh check is an admin's.
  app.use('/api/update-check', adminExcept([{ method: 'GET', path: '/', permission: SIGNED_IN }]), updateCheckRoutes);
  app.use('/api/yt-cookie-check', adminExcept([{ method: 'GET', path: '/', permission: SIGNED_IN }]), ytCookieCheckRoutes);

  // 404 for unmatched routes. Without this, Express's own default 404
  // page (finalhandler) overwrites helmet's Content-Security-Policy
  // header with a bare "default-src 'none'" that omits frame-ancestors
  // and form-action, which ZAP flags (CSP: Failure to Define Directive
  // with No Fallback) - answering here ourselves keeps helmet's headers
  // intact.
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Error handler (must be last)
  app.use(errorHandler);

  return app;
}
