import { Router, Request, Response } from 'express';
import { requirePermission } from '../middleware/rbac.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { BACKUP_HEADER, backupBeforeDeleting } from '../utils/bulk-backup.js';

export const channelGroupRoutes: Router = Router({ mergeParams: true });

const getClient = (req: Request) => {
  const pool: ConnectionPool = req.app.locals.connectionPool;
  return pool.getClient(Number.parseInt(String(req.params.configId)));
};
const getSid = (req: Request) => Number.parseInt(String(req.params.sid));

// Channel groups (their members and permissions) are only used by admin pages
// in the UI (Channel Groups, Tokens, Client Database, Advanced Settings), so the
// whole router is admin-only - reads included.

channelGroupRoutes.get('/', requirePermission('groups.members'), async (req: Request, res: Response, next) => {
  try { res.json(await getClient(req).execute(getSid(req), 'channelgrouplist')); } catch (err) { next(err); }
});

channelGroupRoutes.post('/', requirePermission('groups.edit'), async (req: Request, res: Response, next) => {
  try { res.status(201).json(await getClient(req).execute(getSid(req), 'channelgroupadd', req.body)); } catch (err) { next(err); }
});

channelGroupRoutes.put('/:cgid', requirePermission('groups.edit'), async (req: Request, res: Response, next) => {
  try {
    res.json(await getClient(req).execute(getSid(req), 'channelgrouprename', { cgid: String(req.params.cgid), ...req.body }));
  } catch (err) { next(err); }
});

channelGroupRoutes.delete('/:cgid', requirePermission('groups.edit'), async (req: Request, res: Response, next) => {
  try {
    const backup = await backupBeforeDeleting(req);
    if (backup) res.setHeader(BACKUP_HEADER, backup);
    res.json(await getClient(req).execute(getSid(req), 'channelgroupdel', { cgid: String(req.params.cgid), force: 1 }));
  } catch (err) { next(err); }
});

channelGroupRoutes.get('/:cgid/clients', requirePermission('groups.members'), async (req: Request, res: Response, next) => {
  try {
    res.json(await getClient(req).execute(getSid(req), 'channelgroupclientlist', { cgid: String(req.params.cgid) }));
  } catch (err) { next(err); }
});

// Reverse lookup: every channel-group assignment a given client has, across
// all channels (channelgroupclientlist's cid/cgid params are both optional).
channelGroupRoutes.get('/by-client/:cldbid', requirePermission('groups.members'), async (req: Request, res: Response, next) => {
  try {
    res.json(await getClient(req).execute(getSid(req), 'channelgroupclientlist', { cldbid: String(req.params.cldbid) }));
  } catch (err) { next(err); }
});

channelGroupRoutes.post('/:cgid/assign', requirePermission('groups.members'), async (req: Request, res: Response, next) => {
  try {
    res.json(await getClient(req).execute(getSid(req), 'setclientchannelgroup', { cgid: String(req.params.cgid), ...req.body }));
  } catch (err) { next(err); }
});

channelGroupRoutes.get('/:cgid/permissions', requirePermission('permissions.edit'), async (req: Request, res: Response, next) => {
  try {
    res.json(await getClient(req).execute(getSid(req), 'channelgrouppermlist', { cgid: String(req.params.cgid), '-permsid': '' }));
  } catch (err) { next(err); }
});

channelGroupRoutes.put('/:cgid/permissions', requirePermission('permissions.edit'), async (req: Request, res: Response, next) => {
  try {
    res.json(await getClient(req).execute(getSid(req), 'channelgroupaddperm', { cgid: String(req.params.cgid), ...req.body }));
  } catch (err) { next(err); }
});

channelGroupRoutes.delete('/:cgid/permissions', requirePermission('permissions.edit'), async (req: Request, res: Response, next) => {
  try {
    res.json(await getClient(req).execute(getSid(req), 'channelgroupdelperm', { cgid: String(req.params.cgid), ...req.body }));
  } catch (err) { next(err); }
});
