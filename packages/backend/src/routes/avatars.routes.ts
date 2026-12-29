import { Router, Request, Response } from 'express';
import type { ClientAvatar } from '@ts6/common';
import { requirePermission } from '../middleware/rbac.js';
import { AppError, TSApiError } from '../middleware/error-handler.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { AVATAR_HASH, avatarOwner } from '../utils/client-avatars.js';
import { asTransferError, listDirectory, type RepositoryScope } from '../utils/file-repository.js';
import { sendPicture } from '../utils/picture.js';
import { assertProfilesNotProtected, targetIds } from '../utils/protected-groups.js';
import { sshExecute, toSshAppError } from '../utils/ssh-query.js';

/** The clients' TeamSpeak avatars (#707). Over SSH, because WebQuery has no file commands. */
export const avatarRoutes: Router = Router({ mergeParams: true });

const scopeOf = (req: Request): RepositoryScope => ({
  app: req.app, configId: Number(req.params.configId), sid: Number(req.params.sid), cid: 0,
});
const noAvatar = () => new AppError(404, 'This client has no avatar', undefined, 'AVATAR_GONE');

avatarRoutes.get('/', async (req: Request, res: Response, next) => {
  try {
    const avatars: ClientAvatar[] = (await listDirectory(scopeOf(req), '/')).flatMap((file) => {
      const owner = file.isDirectory ? null : avatarOwner(file.name);
      return owner ? [{ ...owner, modified: file.modified }] : [];
    });
    res.json(avatars);
  } catch (err) { next(toSshAppError(err)); }
});

// The caller adds the time of the last change to the URL, so an answer never goes stale.
avatarRoutes.get('/:hash/image', async (req: Request, res: Response, next) => {
  try {
    const hash = String(req.params.hash);
    if (!AVATAR_HASH.test(hash)) throw new AppError(400, 'Invalid avatar');
    await sendPicture(res, scopeOf(req), `/avatar_${hash}`, 'private, max-age=86400, immutable');
  } catch (err) {
    const converted = asTransferError(err);
    // 2051 = no such file
    next(converted instanceof TSApiError && converted.code === 2051 ? noAvatar() : converted);
  }
});

avatarRoutes.delete('/:cldbid', requirePermission('clients.avatars'), async (req: Request, res: Response, next) => {
  try {
    const [cldbid] = targetIds([req.params.cldbid], 'cldbid');
    const client = (req.app.locals.connectionPool as ConnectionPool).getClient(Number(req.params.configId));
    await assertProfilesNotProtected(req, client, [cldbid]);
    const [profile] = await client.execute(Number(req.params.sid), 'clientgetnamefromdbid', { cldbid: String(cldbid) });
    await sshExecute(req, 'ftdeletefile', { cid: 0, cpw: '', name: `/avatar_${profile.cluid}` });
    res.json({ success: true });
  } catch (err) {
    // 2054 = the file is not there (any more)
    next(err instanceof TSApiError && err.code === 2054 ? noAvatar() : toSshAppError(err));
  }
});
