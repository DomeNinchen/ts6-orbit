import { Router, Request, Response } from 'express';
import { AppError } from '../middleware/error-handler.js';
import { avatarVersionOf, userIdParam } from '../utils/user-avatar.js';

export const userAvatarRoutes: Router = Router();

// GET /:userId/:version - a user's profile picture, for every signed-in user. The version makes the
// address new with every picture, so a browser may keep the answer; an outdated one gets the current
// picture, only not for keeps.
userAvatarRoutes.get('/:userId/:version', async (req: Request, res: Response, next) => {
  try {
    const avatar = await req.app.locals.prisma.userAvatar.findUnique({ where: { userId: userIdParam(req.params.userId) } });
    // The same answer for an account that does not exist: this route must not tell which ids do.
    if (!avatar) throw new AppError(404, 'No profile picture');
    const current = String(avatarVersionOf(avatar)) === req.params.version;
    res.setHeader('Content-Type', avatar.mimeType);
    res.setHeader('Cache-Control', current ? 'private, max-age=31536000, immutable' : 'private, no-cache');
    res.send(Buffer.from(avatar.data));
  } catch (err) { next(err); }
});
