import { Router, Request, Response } from 'express';
import { requireRole, requirePermission } from '../middleware/rbac.js';
import { AppError, TSApiError } from '../middleware/error-handler.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import type { WebQueryClient } from '../ts-client/webquery-client.js';
import { grantCovers, grantOf } from '../utils/vs-access.js';
import { backupBeforeDeleting } from '../utils/bulk-backup.js';
import { changeLogResultOf, cleanUpDeletedVirtualServer } from '../utils/virtual-server-cleanup.js';
import type { VirtualServerDeleteResult } from '@ts6/common';
import { backupsWithSnapshot, readBackupSnapshot } from '../utils/backups.js';
import { compareSnapshots, readSnapshot, type ParsedSnapshot } from '../utils/ts-snapshot.js';
import type {
  BulkOutcome, BulkSkipReason, CleanupScope, ServerCleanupItem, ServerCleanupRequest, SnapshotBackupSource, SnapshotCompareRequest, SnapshotCompareSource, SnapshotMigrateRequest, SnapshotMigrateResult,
  SnapshotRestoreOutcome, SnapshotRestoreRequest, SnapshotRestoreResult,
  ServerTemplateApplyRequest, ServerTemplateApplyResult, ServerTemplateFlowOutcome, ServerTemplateMusicBotOutcome, SnapshotSwitchRequest, SnapshotSwitchResult,
} from '@ts6/common';
import { BULK_MAX, CLEANUP_SCOPES } from '@ts6/common';
import { ensureBulkBackup } from '../utils/bulk-backup.js';
import { resetItems } from '../utils/snapshot-reset.js';
import { listRestoredIds, switchRestoredIds } from '../utils/restored-ids.js';
import { checkMigration, migrate, restoreAll, undecidedPasswords } from '../utils/snapshot-migration.js';
import { applyServerTemplate, byName, exportServerTemplate, flowForServer } from '../utils/server-template.js';
import { assertSecretFields } from '../utils/bot-secrets.js';
import { calledSubflowIds } from '../utils/subflows.js';
import { messageOf } from '../utils/snapshot-restore.js';
import { createFlowWithSubflows, flowAsTemplate } from './bots.routes.js';
import { deployMusicBot } from './music-bots.routes.js';
import { readLiveServer } from '../utils/id-references.js';
import { patient } from '../utils/patient-client.js';
import { asCleared, planCleanup, runCleanup, type CleanupTarget } from '../utils/server-cleanup.js';
import { composeArranged } from './user-templates.routes.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { VoiceBotManager } from '../voice/voice-bot-manager.js';
import { followDeployedChannels, tsText } from '../utils/portal-channels.js';
import { widgetDataCache } from './widget-public.routes.js';

export const virtualServerRoutes: Router = Router({ mergeParams: true });

const getClient = (req: Request) => {
  const pool: ConnectionPool = req.app.locals.connectionPool;
  return pool.getClient(Number.parseInt(String(req.params.configId)));
};

// The mount's server-access check sees no sid here (it is this router's parameter), so a non-admin's
// grant is checked for every /:sid route, and the list only shows the virtual servers it covers.
virtualServerRoutes.param('sid', async (req: Request, _res: Response, next, sidParam) => {
  try {
    if (req.user!.role === 'admin') return next();
    const grant = await grantOf(req.app.locals.prisma, req.user!.id, Number.parseInt(String(req.params.configId)));
    if (!/^[1-9]\d*$/.test(String(sidParam)) || !grantCovers(grant, Number(sidParam))) {
      return next(new AppError(403, 'No access to this virtual server'));
    }
    next();
  } catch (err) { next(err); }
});

virtualServerRoutes.get('/', async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(0, 'serverlist');
    if (req.user!.role === 'admin') return res.json(result);
    const grant = await grantOf(req.app.locals.prisma, req.user!.id, Number.parseInt(String(req.params.configId)));
    res.json((Array.isArray(result) ? result : []).filter((s: { virtualserver_id?: unknown }) => grantCovers(grant, Number(s.virtualserver_id))));
  } catch (err) { next(err); }
});

// Only the admin pages (Statistics, Advanced Settings) read the full server
// info / connection info; the server list above is what every role needs.
virtualServerRoutes.get('/:sid/info', requirePermission('vserver.edit'), async (req: Request, res: Response, next) => {
  try {
    const sid = Number.parseInt(String(req.params.sid));
    const result = await getClient(req).execute(sid, 'serverinfo');
    res.json(result);
  } catch (err) { next(err); }
});

// M3: Whitelist safe parameters for serveredit
export const ALLOWED_SERVER_EDIT_PARAMS = new Set([
  'virtualserver_name', 'virtualserver_welcomemessage', 'virtualserver_maxclients',
  'virtualserver_password', 'virtualserver_hostmessage', 'virtualserver_hostmessage_mode',
  'virtualserver_default_server_group', 'virtualserver_default_channel_group',
  'virtualserver_default_channel_admin_group', 'virtualserver_hostbanner_url',
  'virtualserver_hostbanner_gfx_url', 'virtualserver_hostbanner_gfx_interval',
  'virtualserver_hostbanner_mode', 'virtualserver_hostbutton_tooltip',
  'virtualserver_hostbutton_url', 'virtualserver_hostbutton_gfx_url',
  'virtualserver_icon_id', 'virtualserver_codec_encryption_mode',
  'virtualserver_needed_identity_security_level', 'virtualserver_min_client_version',
  'virtualserver_antiflood_points_tick_reduce', 'virtualserver_antiflood_points_needed_command_block',
  'virtualserver_antiflood_points_needed_ip_block', 'virtualserver_antiflood_points_needed_plugin_block',
  'virtualserver_log_client', 'virtualserver_log_query', 'virtualserver_log_channel',
  'virtualserver_log_permissions', 'virtualserver_log_server', 'virtualserver_log_filetransfer',
  'virtualserver_reserved_slots', 'virtualserver_weblist_enabled',
  'virtualserver_complain_autoban_count', 'virtualserver_complain_autoban_time', 'virtualserver_complain_remove_time',
  'virtualserver_min_clients_in_channel_before_forced_silence', 'virtualserver_priority_speaker_dimm_modificator',
  'virtualserver_download_quota', 'virtualserver_upload_quota',
  'virtualserver_max_download_total_bandwidth', 'virtualserver_max_upload_total_bandwidth',
]);

virtualServerRoutes.put('/:sid', requirePermission('vserver.edit'), async (req: Request, res: Response, next) => {
  try {
    const sid = Number.parseInt(String(req.params.sid));
    const filtered: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(req.body)) {
      if (ALLOWED_SERVER_EDIT_PARAMS.has(key)) filtered[key] = val;
    }
    const result = await getClient(req).execute(sid, 'serveredit', filtered);
    res.json(result);
  } catch (err) { next(err); }
});

virtualServerRoutes.post('/', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(0, 'servercreate', req.body);
    res.status(201).json(result);
  } catch (err) { next(err); }
});

virtualServerRoutes.post('/:sid/start', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const sid = Number.parseInt(String(req.params.sid));
    const result = await getClient(req).execute(0, 'serverstart', { sid });
    res.json(result);
  } catch (err) { next(err); }
});

virtualServerRoutes.post('/:sid/stop', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const sid = Number.parseInt(String(req.params.sid));
    const result = await getClient(req).execute(0, 'serverstop', { sid });
    res.json(result);
  } catch (err) { next(err); }
});

const statusOf = async (client: ReturnType<typeof getClient>, sid: number): Promise<string | undefined> => {
  const list = await client.execute(0, 'serverlist');
  const vs = (Array.isArray(list) ? list : [list]).find((s: { virtualserver_id?: unknown }) => Number(s?.virtualserver_id) === sid);
  return vs ? String(vs.virtualserver_status) : undefined;
};

// TS6 deletes only a stopped server (measured: a running one answers 1035, an unknown sid 1024;
// sids are never handed out again). A stopped server that a query client touched (the bandwidth
// sampler, or the snapshot of the backup before this) is "online virtual": no voice clients, but TS6
// still answers 1035 until it is stopped again - so that one is stopped and retried once.
// Order: state check, backup, delete, then the manager's own data of that server (cleanUpDeletedVirtualServer).
virtualServerRoutes.delete('/:sid', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    if (!/^[1-9]\d*$/.test(String(req.params.sid))) throw new AppError(400, 'Invalid virtual server ID');
    const sid = Number(req.params.sid);
    const configId = Number(req.params.configId);
    const client = getClient(req);
    const status = await statusOf(client, sid);
    if (status === undefined) throw new TSApiError(1024, 'invalid serverID');
    if (status !== 'offline' && status !== 'online virtual') throw new TSApiError(1035, 'server got an invalid status for this operation');

    const backup = await backupBeforeDeleting(req, undefined, true);
    try {
      await client.execute(0, 'serverdelete', { sid });
    } catch (err) {
      if (!(err instanceof TSApiError && err.code === 1035) || (await statusOf(client, sid)) !== 'online virtual') throw err;
      await client.execute(0, 'serverstop', { sid });
      await client.execute(0, 'serverdelete', { sid });
    }

    const result: VirtualServerDeleteResult = { deleted: true, backup, cleanup: null };
    try {
      result.cleanup = await cleanUpDeletedVirtualServer({ prisma: req.app.locals.prisma, botEngine: req.app.locals.botEngine, raid: req.app.locals.raidProtection, ranks: req.app.locals.rankSystem }, configId, sid);
    } catch (err) {
      // TeamSpeak has deleted the server already: say what is left instead of a failure.
      result.cleanupError = (err as Error).message;
      console.error(`[VirtualServers] Clean-up after deleting ${configId}/${sid} failed: ${result.cleanupError}`);
    }
    res.locals.changeLogResult = changeLogResultOf(result, configId, sid);
    res.json(result);
  } catch (err) {
    if (err instanceof TSApiError && err.code === 1035) {
      return next(new AppError(409, 'Only a stopped virtual server can be deleted - stop it first', undefined, 'SERVER_RUNNING'));
    }
    if (err instanceof TSApiError && err.code === 1024) {
      return next(new AppError(404, 'This virtual server does not exist (any more)', undefined, 'SERVER_NOT_FOUND'));
    }
    next(err);
  }
});

virtualServerRoutes.post('/:sid/snapshot', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const sid = Number.parseInt(String(req.params.sid));
    const result = await getClient(req).execute(sid, 'serversnapshotcreate');
    res.json(result);
  } catch (err) { next(err); }
});

// The snapshot file as the Miscellaneous page / a backup saves it ({version, data[, salt]}), plus
// `keepFiles`. Sent as a JSON body: a snapshot is far too large for a query string. The deploy
// recreates every channel with a new id; without -keepfiles their files are gone (measured on TS6).
virtualServerRoutes.post('/:sid/snapshot/deploy', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const sid = Number.parseInt(String(req.params.sid));
    const { version, data, keepFiles } = req.body ?? {};
    if (typeof data !== 'string' || data === '' || (typeof version !== 'string' && typeof version !== 'number')) {
      throw new AppError(400, 'Not a server snapshot (version and data are missing)');
    }
    // -mapping: TeamSpeak answers with the new channel ids.
    const params: Record<string, string> = { version: String(version), data, '-mapping': '' };
    if (keepFiles === true) params['-keepfiles'] = '';
    const result = await getClient(req).executePost(sid, 'serversnapshotdeploy', params, true);
    // The own channels of the portal (#706) stay their owners'. The snapshot is in place, so a failure here is not one of the deploy.
    const mapping = (Array.isArray(result) ? result : []).map((r) => ({ ocid: Number(r?.ocid), ncid: Number(r?.ncid) })).filter((r) => r.ncid > 0);
    await followDeployedChannels(req.app.locals.prisma as PrismaClient, getClient(req), Number.parseInt(String(req.params.configId)), sid, mapping)
      .catch((err) => console.warn(`[Portal] The own channels on ${String(req.params.configId)}/${sid} could not be found again after the snapshot: ${tsText(err)}`));
    res.json(result);
  } catch (err) { next(err); }
});

// The backups that hold a snapshot of this virtual server: what the compare page offers next to a file.
virtualServerRoutes.get('/:sid/snapshot/compare-sources', requireRole('admin'), (req: Request, res: Response) => {
  const sources: SnapshotBackupSource[] = backupsWithSnapshot(Number.parseInt(String(req.params.configId)), Number.parseInt(String(req.params.sid)));
  res.json(sources);
});

/** One side of a comparison, or what a migration takes over: read, and never stored. */
async function readSource(req: Request, source: SnapshotCompareSource | undefined, side: string): Promise<ParsedSnapshot> {
  const configId = Number.parseInt(String(req.params.configId));
  const sid = Number.parseInt(String(req.params.sid));
  const live = async (client: WebQueryClient, id: number) => {
    const result = await client.execute(id, 'serversnapshotcreate');
    return readSnapshot((Array.isArray(result) ? result[0] : result) ?? {});
  };
  if (source?.type === 'file') return readSnapshot(source.snapshot ?? {});
  if (source?.type === 'backup' && typeof source.kind === 'string' && typeof source.name === 'string') return readSnapshot(readBackupSnapshot(source.kind, source.name, configId, sid));
  if (source?.type === 'live') return live(getClient(req), sid);
  if (source?.type === 'server' && Number.isInteger(source.configId) && Number.isInteger(source.sid) && source.sid > 0) {
    try {
      return await live((req.app.locals.connectionPool as ConnectionPool).getClient(source.configId), source.sid);
    } catch (err) {
      // Which of the two servers it was is what the admin has to know first.
      const { message, details, failedPermission } = err as Error & { details?: string; failedPermission?: string };
      const more = failedPermission ?? details;
      throw new AppError(502, 'The other server could not be read', `${message}${more ? ` (${more})` : ''}`, 'OTHER_SERVER');
    }
  }
  throw new AppError(400, `Name a snapshot file, a backup, the live server or another one for the ${side} side`);
}

/** The backup before restoring or migrating; without one nothing happens, unless the dialog says so. */
async function backupFirst(req: Request, configId: number, sid: number, username: string): Promise<string | undefined> {
  try {
    return await ensureBulkBackup(req.app.locals.prisma, req.app.locals.connectionPool, configId, sid, username, Date.now(), true);
  } catch (err) {
    const reason = err instanceof AppError && err.details ? `${err.message}: ${err.details}` : (err as Error).message;
    throw new AppError(409, 'The backup before restoring failed, so nothing was restored', reason, 'BACKUP_FAILED');
  }
}

/** The change log keeps one line per group or channel, like a bulk action (R9). */
const notDone = ({ permFailures, members, clients }: SnapshotRestoreOutcome) => ([
  [permFailures?.length, 'permission(s) not set'],
  [members?.failed, 'member(s) not added'],
  [clients?.failures && clients.inSnapshot - clients.restored! - clients.missing!, 'client(s) without all of their channel group and permissions'],
] as const).filter(([n]) => n).map(([n, what]) => `${n} ${what}`).join(', ');
const restoreLog = (outcomes: SnapshotRestoreOutcome[]) => outcomes.map((o): BulkOutcome => ({
  id: o.oldId,
  name: `${o.name}${o.newId ? ` -> #${o.newId}${o.createdAs ? ` "${o.createdAs}"` : ''}` : ''}`,
  status: o.status === 'created' ? 'ok' : o.status === 'failed' ? 'failed' : 'skipped',
  ...(o.status === 'skipped' ? { reason: o.reason === 'not-in-snapshot' ? 'not-found' as const : o.reason as BulkSkipReason } : {}),
  ...(o.message ? { message: o.message } : notDone(o) ? { message: notDone(o) } : {}),
}));

// Two sides, each a file, a backup's snapshot of this virtual server, the live server (`against` defaults
// to it), or another live virtual server of any connection (admins may use all). A live side is a fresh
// snapshot read in memory and never stored (it holds the server's keys and client identities).
// Read-only: marked as dryRun so the change log leaves it out.
virtualServerRoutes.post('/:sid/snapshot/compare', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const configId = Number.parseInt(String(req.params.configId));
    const sid = Number.parseInt(String(req.params.sid));
    const body = (req.body ?? {}) as Partial<SnapshotCompareRequest>;
    res.locals.dryRun = true;
    const [before, after] = await Promise.all([readSource(req, body.source, 'before'), readSource(req, body.against ?? { type: 'live' }, 'after')]);
    const serverOf = (s: SnapshotCompareSource | undefined) => (s?.type === 'server' ? `${s.configId}:${s.sid}` : `${configId}:${sid}`);
    res.json(compareSnapshots(before, after, body.byName === true || serverOf(body.source) !== serverOf(body.against)));
  } catch (err) { next(err); }
});

// Brings single groups and channels back from a snapshot (a file or a backup) as new ones. dryRun = the
// preview (nothing created, no backup, no change-log row). Otherwise a before-bulk backup of this virtual
// server is taken first; when it fails nothing happens unless the dialog sends skipBackup. Groups come
// first, then channels (whose permissions may name a group).
virtualServerRoutes.post('/:sid/snapshot/restore', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const configId = Number.parseInt(String(req.params.configId));
    const sid = Number.parseInt(String(req.params.sid));
    const body = (req.body ?? {}) as Partial<SnapshotRestoreRequest>;
    if (body.dryRun === true) res.locals.dryRun = true;
    const source = body.source;
    let snapshot;
    if (source?.type === 'file') snapshot = source.snapshot;
    else if (source?.type === 'backup' && typeof source.kind === 'string' && typeof source.name === 'string') snapshot = readBackupSnapshot(source.kind, source.name, configId, sid);
    else throw new AppError(400, 'Name the snapshot file or backup to restore from');
    const choices = body.groups === undefined ? [] : body.groups;
    const channelChoices = body.channels === undefined ? [] : body.channels;
    const resetChoices = body.reset === undefined ? [] : body.reset;
    const optString = (v: unknown) => v === undefined || typeof v === 'string';
    const strings = (v: unknown) => v === undefined || (Array.isArray(v) && v.length <= 1000 && v.every((x) => typeof x === 'string'));
    const total = (Array.isArray(choices) ? choices.length : 0) + (Array.isArray(channelChoices) ? channelChoices.length : 0) + (Array.isArray(resetChoices) ? resetChoices.length : 0);
    if (!Array.isArray(choices) || !Array.isArray(channelChoices) || !Array.isArray(resetChoices) || total === 0 || total > BULK_MAX
      || !choices.every((c) => (c?.kind === 'serverGroup' || c?.kind === 'channelGroup') && Number.isInteger(c.id) && c.id > 0 && optString(c.newName))
      || !channelChoices.every((c) => Number.isInteger(c?.id) && c.id > 0 && optString(c.newName) && optString(c.password))
      || !resetChoices.every((c) => ['serverGroup', 'channelGroup', 'channel'].includes(c?.kind) && Number.isInteger(c.id) && c.id > 0 && strings(c.perms) && strings(c.fields))) {
      throw new AppError(400, `Name 1 to ${BULK_MAX} groups (kind, id, optional newName), channels (id, optional newName and password) or objects to reset (kind, id, perms, fields)`);
    }
    const snap = readSnapshot(snapshot ?? {});
    const dryRun = body.dryRun === true;
    const username = req.user?.username ?? 'unknown';
    const backup = !dryRun && body.skipBackup !== true ? await backupFirst(req, configId, sid, username) : undefined;
    const outcomes = await restoreAll(getClient(req), req.app.locals.prisma, configId, sid, snap, { groups: choices, channels: channelChoices }, { dryRun, members: body.members === true, username });
    const resets = resetChoices.length ? await resetItems(getClient(req), sid, snap, resetChoices, { dryRun }) : undefined;
    if (!dryRun) res.locals.bulkOutcomes = restoreLog(outcomes).concat((resets ?? []).map((r): BulkOutcome => ({
      id: r.id,
      name: `${r.name}: ${r.key}`,
      status: r.status === 'ok' ? 'ok' : r.status === 'failed' ? 'failed' : 'skipped',
      ...(r.status === 'skipped' ? { reason: 'not-found' as const } : {}),
      ...(r.message ? { message: r.message } : {}),
    })));
    const result: SnapshotRestoreResult = { ...(dryRun ? { dryRun: true as const } : {}), outcomes, ...(resets ? { resets } : {}), ...(backup ? { backup } : {}) };
    res.json(result);
  } catch (err) { next(err); }
});

// The migration assistant (#702): every group and channel of a snapshot file or of another virtual server
// onto this one. dryRun = the check (rights, what cannot come along, what is here already). A run creates
// only what is missing, after a backup, and starts only when every channel that had a password is decided.
const migrating = new Set<string>(); // a second one, or a template, would not know what the first is creating
virtualServerRoutes.post('/:sid/snapshot/migrate', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const configId = Number.parseInt(String(req.params.configId));
    const sid = Number.parseInt(String(req.params.sid));
    const body = (req.body ?? {}) as Partial<SnapshotMigrateRequest>;
    if (body.dryRun === true) res.locals.dryRun = true;
    const { source, groups = [], channels = [] } = body;
    if (source?.type !== 'file' && source?.type !== 'server') throw new AppError(400, 'Name the snapshot file or the other server to take over from');
    if (source.type === 'server' && source.configId === configId && source.sid === sid) throw new AppError(400, 'Choose another virtual server: this one cannot be taken over onto itself');
    const optString = (v: unknown) => v === undefined || typeof v === 'string';
    if (!Array.isArray(groups) || !Array.isArray(channels)
      || !groups.every((g) => (g?.kind === 'serverGroup' || g?.kind === 'channelGroup') && Number.isInteger(g.id) && optString(g.newName))
      || !channels.every((c) => Number.isInteger(c?.id) && optString(c.newName) && optString(c.password) && (c.noPassword === undefined || typeof c.noPassword === 'boolean'))) {
      throw new AppError(400, 'Groups are named by kind, id and newName, channels by id, newName, password and noPassword');
    }
    const snap = await readSource(req, source, 'source');
    const username = req.user?.username ?? 'unknown';
    const run = (dryRun: boolean) => migrate(getClient(req), req.app.locals.prisma, configId, sid, snap, { groups, channels }, { dryRun, username, ...(source.type === 'server' ? { from: `${source.configId}:${source.sid}` } : {}) });
    const preview = await run(true);
    const sourceName = snap.server.virtualserver_name ?? '';
    if (body.dryRun === true) {
      const result: SnapshotMigrateResult = { dryRun: true, sourceName, outcomes: preview, check: await checkMigration(getClient(req), sid, snap, preview) };
      return res.json(result);
    }
    const undecided = undecidedPasswords(preview, channels);
    if (undecided.length) throw new AppError(400, 'Every channel that had a password needs a new one, or the decision to come over without one', undecided.map((o) => o.name).join(', '), 'PASSWORDS_UNDECIDED');
    const target = `${configId}:${sid}`;
    if (migrating.has(target)) throw new AppError(409, 'A transfer onto this virtual server is still running', undefined, 'MIGRATION_RUNNING');
    migrating.add(target);
    try {
      const backup = body.skipBackup !== true ? await backupFirst(req, configId, sid, username) : undefined;
      const outcomes = await run(false);
      // The log has room for 100 lines: not for what simply stayed as it was, which is every same-named group and channel.
      res.locals.bulkOutcomes = restoreLog(outcomes.filter((o) => o.createdAs !== undefined || !['name-taken', 'already-restored'].includes(o.reason ?? '')));
      const result: SnapshotMigrateResult = { sourceName, outcomes, ...(backup ? { backup } : {}) };
      res.json(result);
    } finally { migrating.delete(target); }
  } catch (err) { next(err); }
});

// This virtual server as a template file (#707): no clients, secrets or ids. ?server=1 adds its settings.
virtualServerRoutes.get('/:sid/template', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { prisma } = req.app.locals;
    const [serverConfigId, virtualServerId] = [Number.parseInt(String(req.params.configId)), Number.parseInt(String(req.params.sid))];
    const [snap, rows] = await Promise.all([readSource(req, { type: 'live' }, 'source'), prisma.botFlow.findMany({ where: { serverConfigId, virtualServerId }, orderBy: { id: 'asc' } })]);
    // A subflow comes along in the file of each flow that calls it; one that nothing calls is a file of its own.
    const called = new Set(rows.flatMap((f: { flowData: string }) => calledSubflowIds(JSON.parse(f.flowData))));
    const flows = rows.filter((f: { id: number; kind: string }) => f.kind !== 'subflow' || !called.has(f.id))
      .map((f: any) => ({ name: f.name, asTemplate: async (prepare: (flowData: any) => void) => (await flowAsTemplate(prisma, f, prepare)).template }));
    res.json(await exportServerTemplate(snap, snap.server.virtualserver_name ?? '', req.query.server === '1', flows));
  } catch (err) { next(err); }
});

/** The names a saved flow may know its objects by, as they are on the virtual server now. */
async function namesOn(prisma: PrismaClient, now: ParsedSnapshot, configId: number, voicePort: number) {
  const bots = await prisma.musicBot.findMany({ where: { serverConfigId: configId, voicePort }, select: { id: true, name: true } });
  return {
    servergroup: byName([...now.serverGroups.values()]), channelgroup: byName([...now.channelGroups.values()]),
    channel: byName([...now.channels.values()].map((c) => ({ id: c.id, name: c.fields.channel_name }))), bot: byName(bots),
  };
}

const CLEANUP_WORDS: Record<ServerCleanupItem['kind'], string> = { channel: 'channel', serverGroup: 'server group', channelGroup: 'channel group', musicBot: 'music bot' };

/** Both the clean-up and a deploy wait where TeamSpeak's flood protection turns them away. */
function cleanupTarget(req: Request): CleanupTarget {
  const [configId, sid] = [Number.parseInt(String(req.params.configId)), Number.parseInt(String(req.params.sid))];
  const client = patient(getClient(req));
  return {
    client, configId, sid, prisma: req.app.locals.prisma,
    live: async () => { const answer = await client.execute(sid, 'serversnapshotcreate'); return readSnapshot((Array.isArray(answer) ? answer[0] : answer) ?? {}); },
    removeBot: (id) => (req.app.locals.voiceBotManager as VoiceBotManager).removeBot(id),
  };
}

function readScopes(scopes: unknown): CleanupScope[] {
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((s) => CLEANUP_SCOPES.includes(s))) throw new AppError(400, `scopes must be a list of: ${CLEANUP_SCOPES.join(', ')}`);
  return scopes;
}

// Deletes the channels, groups, permissions and music bots of this virtual server, as chosen. dryRun = the list. A run needs
// the list's hash and the typed name of the server, takes a backup with a snapshot first, and deletes nothing without one.
virtualServerRoutes.post('/:sid/cleanup', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const { scopes, dryRun, hash, confirmName } = (req.body ?? {}) as Partial<ServerCleanupRequest>;
    const wanted = readScopes(scopes);
    if (dryRun === true) res.locals.dryRun = true;
    const target = cleanupTarget(req);
    const lock = `${target.configId}:${target.sid}`;
    if (dryRun === true) return res.json(await planCleanup(target, wanted));
    if (migrating.has(lock)) throw new AppError(409, 'A transfer onto this virtual server is still running', undefined, 'MIGRATION_RUNNING');
    migrating.add(lock);
    try {
      const plan = await planCleanup(target, wanted);
      if (typeof confirmName !== 'string' || confirmName.trim() !== plan.serverName.trim()) throw new AppError(400, 'The typed name is not the name of this virtual server, so nothing was deleted', undefined, 'CONFIRM_NAME');
      if (hash !== plan.hash) throw new AppError(409, 'Something changed on the virtual server since the list was made, so nothing was deleted', undefined, 'CLEANUP_CHANGED');
      let backup: string;
      try {
        backup = await ensureBulkBackup(target.prisma, req.app.locals.connectionPool, target.configId, target.sid, req.user?.username ?? 'unknown', Date.now(), true);
      } catch (err) {
        throw new AppError(409, 'The backup before the clean-up failed, so nothing was deleted', messageOf(err), 'CLEANUP_BACKUP_FAILED');
      }
      const result = await runCleanup(target, plan);
      res.locals.bulkOutcomes = result.items.map(({ id, kind, name, action, status, message }): BulkOutcome => ({
        id, name: `${action === 'clear' ? 'Permissions of ' : ''}${CLEANUP_WORDS[kind]} ${name}`, status: status === 'done' ? 'ok' : status === 'failed' ? 'failed' : 'skipped', ...(message ? { message } : {}),
      }));
      res.json({ ...result, backup });
    } finally { migrating.delete(lock); }
  } catch (err) { next(err); }
});

// Puts a package, or parts of the library, on this virtual server, with the changes made to it. dryRun = the preview. A run takes a backup first,
// creates what is missing, sets same-named groups and channels to the template (mode full), and adds the music bots and the
// flows switched off. It waits where TeamSpeak's flood protection turns it away.
virtualServerRoutes.post('/:sid/template/apply', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const configId = Number.parseInt(String(req.params.configId));
    const sid = Number.parseInt(String(req.params.sid));
    const body = (req.body ?? {}) as Partial<ServerTemplateApplyRequest>;
    if (body.dryRun === true) res.locals.dryRun = true;
    const { channels = [] } = body;
    if (!Array.isArray(channels) || !channels.every((c) => Number.isInteger(c?.id) && c.newName === undefined && (c.password === undefined || typeof c.password === 'string') && (c.noPassword === undefined || typeof c.noPassword === 'boolean'))) {
      throw new AppError(400, 'Channels are named by id, password and noPassword');
    }
    if (body.mode !== undefined && body.mode !== 'full' && body.mode !== 'add') throw new AppError(400, 'mode must be full or add');
    const template = await composeArranged(req.app.locals.prisma, body);
    const target = cleanupTarget(req);
    const cleared = body.dryRun === true && body.afterCleanup !== undefined ? await planCleanup(target, readScopes(body.afterCleanup)) : null;
    const { client, live } = cleared ? asCleared(cleared, target.client, target.live) : target;
    const { prisma } = req.app.locals;
    const username = req.user?.username ?? 'unknown';
    const apply = (dryRun: boolean) => applyServerTemplate(client, prisma, configId, sid, template, live, { dryRun, username, server: body.server === true, mode: body.mode, channels });
    const files = body.flows === true ? template.flows ?? [] : [];
    const names = new Set((files.length ? await prisma.botFlow.findMany({ where: { serverConfigId: configId, virtualServerId: sid }, select: { name: true } }) : []).map((f: { name: string }) => f.name));

    const bots = body.musicBots === true ? template.musicBots ?? [] : [];
    const { port: voicePort } = bots.length || files.length ? await readLiveServer(client, sid) : { port: 0 };
    const botNames = new Set((bots.length && !cleared?.items.some((i) => i.kind === 'musicBot') ? await prisma.musicBot.findMany({ where: { serverConfigId: configId, voicePort }, select: { name: true } }) : []).map((b: { name: string }) => b.name));

    const preview = await apply(true);
    if (body.dryRun === true) {
      const { leftOut: _none, ...check } = await checkMigration(client, sid, preview.snap, preview.result.outcomes, preview.aligned);
      const flows = files.map((f): ServerTemplateFlowOutcome => ({ name: f.name, status: names.has(f.name) ? 'skipped' : 'ready', open: [] }));
      const musicBots = bots.map((b): ServerTemplateMusicBotOutcome => ({ name: b.name, status: botNames.has(b.name) ? 'skipped' : 'ready' }));
      const result: ServerTemplateApplyResult = { dryRun: true, ...preview.result, flows, musicBots, check };
      return res.json(result);
    }
    const undecided = preview.result.passwords.filter((ref) => !channels.some((c) => c.id === ref && (c.password || c.noPassword === true)));
    if (undecided.length) throw new AppError(400, 'Every channel that had a password needs a new one, or the decision to come over without one', undecided.map((ref) => preview.snap.channels.get(ref)!.fields.channel_name).join(', '), 'PASSWORDS_UNDECIDED');
    const lock = `${configId}:${sid}`;
    if (migrating.has(lock)) throw new AppError(409, 'A transfer onto this virtual server is still running', undefined, 'MIGRATION_RUNNING');
    migrating.add(lock);
    try {
      const backup = body.skipBackup !== true ? await backupFirst(req, configId, sid, username) : undefined;
      const { result: done, ids } = await apply(false);
      // The bots before the flows, which may name them. After a stop nothing more: what is left comes with the next run.
      const musicBots: ServerTemplateMusicBotOutcome[] = [];
      for (const bot of bots) {
        if (botNames.has(bot.name)) { musicBots.push({ name: bot.name, status: 'skipped' }); continue; }
        if (done.stopped) { musicBots.push({ name: bot.name, status: 'failed' }); continue; }
        try {
          musicBots.push({ name: bot.name, status: 'created', id: (await deployMusicBot(req, bot, { name: bot.name, serverConfigId: configId, voicePort })).id });
        } catch (err) { musicBots.push({ name: bot.name, status: 'failed', message: messageOf(err) }); }
      }
      // Without the names the settings are listed as still to fill in.
      const named = files.length && !done.stopped ? await live().then((now) => namesOn(prisma, now, configId, voicePort)).catch(() => ({})) : {};
      const flows: ServerTemplateFlowOutcome[] = [];
      for (const file of files) {
        if (names.has(file.name)) { flows.push({ name: file.name, status: 'skipped', open: [] }); continue; }
        // Now it would name groups and channels that are not there yet, and the next run would leave it as it is.
        if (done.stopped) { flows.push({ name: file.name, status: 'failed', open: [] }); continue; }
        try {
          const { flowData, subflows, open } = flowForServer(file, ids, named);
          for (const f of [flowData, ...subflows.map((s) => s.flow)]) assertSecretFields(f);
          const { bot } = await createFlowWithSubflows(prisma, {
            flowData, subflows, name: file.name, description: file.description ?? null, kind: file.kind === 'subflow' ? 'subflow' : 'flow',
            serverConfigId: configId, virtualServerId: sid, createdBy: req.user?.username ?? null, source: 'import',
          });
          flows.push({ name: file.name, status: 'created', id: bot.id, open });
        } catch (err) { flows.push({ name: file.name, status: 'failed', message: messageOf(err), open: [] }); }
      }
      res.locals.bulkOutcomes = templateLog(done, flows, musicBots);
      const result: ServerTemplateApplyResult = { ...done, flows, musicBots, ...(backup ? { backup } : {}) };
      res.json(result);
    } finally { migrating.delete(lock); }
  } catch (err) { next(err); }
});

/** One line for each group, channel, flow and music bot that a template made or changed; what stayed as it was has none. */
function templateLog({ outcomes, changes }: Pick<ServerTemplateApplyResult, 'outcomes' | 'changes'>, flows: ServerTemplateFlowOutcome[], musicBots: ServerTemplateMusicBotOutcome[]): BulkOutcome[] {
  const changed = new Map<string, ServerTemplateApplyResult['changes']>();
  for (const c of changes) changed.set(`${c.kind}:${c.id}`, [...(changed.get(`${c.kind}:${c.id}`) ?? []), c]);
  return [
    ...outcomes.filter((o) => !['name-taken', 'already-restored'].includes(o.reason ?? '')).map((o) => ({ ...restoreLog([o])[0], id: o.newId ?? 0 })),
    ...[...changed.values()].map((list): BulkOutcome => {
      const failed = list.filter((c) => c.status === 'failed');
      return { id: list[0].id, name: `${list[0].name || 'Server settings'}: ${list.length - failed.length} set`, status: failed.length ? 'failed' : 'ok', ...(failed.length ? { message: failed.map((c) => `${c.key}: ${c.message}`).join('; ').slice(0, 500) } : {}) };
    }),
    ...[...musicBots.map((b) => ({ ...b, name: `Music bot ${b.name}` })), ...flows.map((f) => ({ ...f, name: `Flow ${f.name}` }))].filter((f) => f.status !== 'skipped').map((f): BulkOutcome => ({ id: f.id ?? 0, name: f.name, status: f.status === 'created' ? 'ok' : 'failed', ...(f.message ? { message: f.message } : {}) })),
  ];
}

// The stored assignments old id -> new id of this virtual server: shown and deleted in the assistant.
virtualServerRoutes.get('/:sid/snapshot/restored-ids', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    res.json(await listRestoredIds(getClient(req), req.app.locals.prisma, Number.parseInt(String(req.params.configId)), Number.parseInt(String(req.params.sid))));
  } catch (err) { next(err); }
});

virtualServerRoutes.delete('/:sid/snapshot/restored-ids', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const ids: unknown = req.body?.ids;
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => Number.isInteger(id))) throw new AppError(400, 'Name the ids of the assignments to delete');
    const { count } = await req.app.locals.prisma.restoredId.deleteMany({ where: { serverConfigId: Number.parseInt(String(req.params.configId)), sid: Number.parseInt(String(req.params.sid)), id: { in: ids } } });
    res.json({ deleted: count });
  } catch (err) { next(err); }
});

// After a restore: puts the new id in the places that still name the old one, as far as the admin ticked
// them. The new id comes from the stored assignment, never from the request; every place is checked again
// here, and what cannot be switched is skipped and said so.
virtualServerRoutes.post('/:sid/snapshot/switch-references', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const configId = Number.parseInt(String(req.params.configId));
    const sid = Number.parseInt(String(req.params.sid));
    const items = (req.body as Partial<SnapshotSwitchRequest> | undefined)?.items;
    if (!Array.isArray(items) || items.length === 0 || items.length > BULK_MAX
      || !items.every((i) => ['serverGroup', 'channelGroup', 'channel'].includes(i?.kind) && Number.isInteger(i.oldId) && i.oldId > 0
        && Array.isArray(i.places) && i.places.length > 0 && i.places.length <= 5000 && i.places.every((p) => typeof p === 'string'))) {
      throw new AppError(400, `Name 1 to ${BULK_MAX} objects (kind, oldId, places)`);
    }
    const result: SnapshotSwitchResult = { outcomes: await switchRestoredIds(getClient(req), req.app.locals.prisma, configId, sid, items, {
      botEngine: req.app.locals.botEngine, raid: req.app.locals.raidProtection, ranks: req.app.locals.rankSystem,
      voiceBots: req.app.locals.voiceBotManager, widgetCache: widgetDataCache, username: req.user?.username,
    }) };
    res.locals.bulkOutcomes = result.outcomes.map((o): BulkOutcome => ({
      id: o.oldId,
      name: [`${o.kind} #${o.oldId}${o.newId ? ` -> #${o.newId}` : ''}: ${o.where}`, o.detail, o.field].filter(Boolean).join(' / '),
      status: o.status === 'switched' ? 'ok' : o.status,
      ...(o.reason ? { reason: o.reason } : {}),
      ...(o.message ? { message: o.message } : {}),
    }));
    res.json(result);
  } catch (err) { next(err); }
});

virtualServerRoutes.get('/:sid/connection-info', requirePermission('vserver.edit'), async (req: Request, res: Response, next) => {
  try {
    const sid = Number.parseInt(String(req.params.sid));
    const result = await getClient(req).execute(sid, 'serverrequestconnectioninfo');
    res.json(result);
  } catch (err) { next(err); }
});

// Wipes every group/client/channel permission on this server and recreates
// the default template groups - genuinely destructive, matches this app's
// existing Danger Zone confirmation pattern on the frontend.
virtualServerRoutes.post('/:sid/permission-reset', requireRole('admin'), async (req: Request, res: Response, next) => {
  try {
    const sid = Number.parseInt(String(req.params.sid));
    const result = await getClient(req).execute(sid, 'permreset');
    res.json(result);
  } catch (err) { next(err); }
});
