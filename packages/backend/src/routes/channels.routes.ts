import { Router, Request, Response } from 'express';
import { requirePermission } from '../middleware/rbac.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { BACKUP_HEADER, backupBeforeDeleting } from '../utils/bulk-backup.js';

export const channelRoutes: Router = Router({ mergeParams: true });

const getClient = (req: Request) => {
  const pool: ConnectionPool = req.app.locals.connectionPool;
  return pool.getClient(Number.parseInt(String(req.params.configId)));
};
const getSid = (req: Request) => Number.parseInt(String(req.params.sid));

channelRoutes.get('/', async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(getSid(req), 'channellist', {
      '-topic': '', '-flags': '', '-voice': '', '-limits': '', '-icon': '', '-secondsempty': '',
    });
    res.json(result);
  } catch (err) { next(err); }
});

// The channel list above is what every role's Channels / Clients page needs. A
// single channel's full info and its permissions are only read by admin UI
// (the edit / duplicate dialogs, the Permissions page).
channelRoutes.get('/:cid', requirePermission('channels.edit'), async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(getSid(req), 'channelinfo', { cid: String(req.params.cid) });
    res.json(result);
  } catch (err) { next(err); }
});

channelRoutes.post('/', requirePermission('channels.edit'), async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(getSid(req), 'channelcreate', req.body);
    res.status(201).json(result);
  } catch (err) { next(err); }
});

channelRoutes.put('/:cid', requirePermission('channels.edit'), async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(getSid(req), 'channeledit', { cid: String(req.params.cid), ...req.body });
    res.json(result);
  } catch (err) { next(err); }
});

channelRoutes.delete('/:cid', requirePermission('channels.delete'), async (req: Request, res: Response, next) => {
  try {
    const backup = await backupBeforeDeleting(req);
    if (backup) res.setHeader(BACKUP_HEADER, backup);
    const result = await getClient(req).execute(getSid(req), 'channeldelete', {
      cid: String(req.params.cid), force: req.query.force || 1,
    });
    res.json(result);
  } catch (err) { next(err); }
});

channelRoutes.post('/:cid/move', requirePermission('channels.edit'), async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(getSid(req), 'channelmove', {
      cid: String(req.params.cid), ...req.body,
    });
    res.json(result);
  } catch (err) { next(err); }
});

channelRoutes.get('/:cid/permissions', requirePermission('permissions.edit'), async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(getSid(req), 'channelpermlist', {
      cid: String(req.params.cid), '-permsid': '',
    });
    res.json(result);
  } catch (err) { next(err); }
});

channelRoutes.put('/:cid/permissions', requirePermission('permissions.edit'), async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(getSid(req), 'channeladdperm', {
      cid: String(req.params.cid), ...req.body,
    });
    res.json(result);
  } catch (err) { next(err); }
});

channelRoutes.delete('/:cid/permissions', requirePermission('permissions.edit'), async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(getSid(req), 'channeldelperm', {
      cid: String(req.params.cid), ...req.body,
    });
    res.json(result);
  } catch (err) { next(err); }
});

// Channel-client permissions: an override for one specific client within one
// specific channel - the 5th permission tier alongside server group/channel
// group/channel/client. Unlike those, TS3 has no command to list every such
// override server-wide; you must already know the (cid, cldbid) pair.
channelRoutes.get('/:cid/clients/:cldbid/permissions', requirePermission('permissions.edit'), async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(getSid(req), 'channelclientpermlist', {
      cid: String(req.params.cid), cldbid: String(req.params.cldbid), '-permsid': '',
    });
    res.json(result);
  } catch (err) { next(err); }
});

channelRoutes.put('/:cid/clients/:cldbid/permissions', requirePermission('permissions.edit'), async (req: Request, res: Response, next) => {
  try {
    // channelclientaddperm only takes permsid/permvalue - no permnegated/permskip
    const { permsid, permvalue } = req.body;
    const result = await getClient(req).execute(getSid(req), 'channelclientaddperm', {
      cid: String(req.params.cid), cldbid: String(req.params.cldbid), permsid, permvalue,
    });
    res.json(result);
  } catch (err) { next(err); }
});

channelRoutes.delete('/:cid/clients/:cldbid/permissions', requirePermission('permissions.edit'), async (req: Request, res: Response, next) => {
  try {
    const result = await getClient(req).execute(getSid(req), 'channelclientdelperm', {
      cid: String(req.params.cid), cldbid: String(req.params.cldbid), ...req.body,
    });
    res.json(result);
  } catch (err) { next(err); }
});
