import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { requireRole } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { validatePassword } from '../utils/validate-password.js';
import { sameLogin } from '../utils/issue-tokens.js';
import { isAssignableRole } from '../utils/role-table.js';
import { WITH_AVATAR_VERSION, avatarVersionOf, receiveAvatar, removeAvatar, saveAvatar, userIdParam } from '../utils/user-avatar.js';


export const userRoutes: Router = Router();

userRoutes.use(requireRole('admin'));

userRoutes.get('/', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const users = await prisma.user.findMany({
      select: { id: true, username: true, email: true, authProvider: true, displayName: true, role: true, enabled: true, createdAt: true, lastLoginAt: true, ...WITH_AVATAR_VERSION },
      orderBy: { id: 'asc' },
    });
    res.json(users.map(({ avatar, ...user }: any) => ({ ...user, avatarVersion: avatarVersionOf(avatar) })));
  } catch (err) { next(err); }
});

// GET /protected-groups - per server connection, how many server groups are marked protected (any
// virtual server). Lets the role dialog warn before a moderator gets a connection with none.
userRoutes.get('/protected-groups', async (req: Request, res: Response, next) => {
  try {
    const rows = await req.app.locals.prisma.protectedServerGroup.groupBy({ by: ['serverConfigId'], _count: { _all: true } });
    res.json(rows.map((r: { serverConfigId: number; _count: { _all: number } }) => ({ serverConfigId: r.serverConfigId, count: r._count._all })));
  } catch (err) { next(err); }
});

userRoutes.post('/', async (req: Request, res: Response, next) => {
  try {
    const { username, password, displayName, role } = req.body;
    if (!username || !password || !displayName) throw new AppError(400, 'Username, password, and display name required');

    const pwError = validatePassword(password);
    if (pwError) throw new AppError(400, pwError);

    const assignedRole = role || 'viewer';
    if (!isAssignableRole(assignedRole)) throw new AppError(400, 'Invalid role');

    const prisma = req.app.locals.prisma;
    const passwordHash = await bcrypt.hash(password, 12);
    let user;
    try {
      user = await prisma.user.create({
        data: { username, passwordHash, displayName, role: assignedRole },
      });
    } catch (err: any) {
      if (err.code === 'P2002') throw new AppError(400, 'Username already taken');
      throw err;
    }

    res.status(201).json({ id: user.id, username: user.username });
  } catch (err) { next(err); }
});

userRoutes.put('/:userId', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const id = Number.parseInt(String(req.params.userId));
    const target = await prisma.user.findUnique({ where: { id } });
    if (!target) throw new AppError(404, 'User not found');

    // Would this request take an active admin's admin status away (role change or disable)?
    const wouldLoseAdminStatus = target.role === 'admin' && target.enabled && (
      (req.body.role !== undefined && req.body.role !== 'admin') ||
      req.body.enabled === false
    );
    if (wouldLoseAdminStatus) {
      if (id === req.user!.id) throw new AppError(400, 'You cannot remove your own admin role or disable your own account');
      const otherActiveAdmins = await prisma.user.count({ where: { role: 'admin', enabled: true, id: { not: id } } });
      if (otherActiveAdmins === 0) throw new AppError(400, 'Cannot remove the last active admin');
    }

    const data: any = {};
    if (req.body.username !== undefined) data.username = req.body.username;
    if (req.body.displayName !== undefined) data.displayName = req.body.displayName;
    if (req.body.role !== undefined) {
      if (!isAssignableRole(req.body.role)) throw new AppError(400, 'Invalid role');
      data.role = req.body.role;
    }
    if (req.body.enabled !== undefined) data.enabled = req.body.enabled;
    if (req.body.password) {
      const pwError = validatePassword(req.body.password);
      if (pwError) throw new AppError(400, pwError);
      data.passwordHash = await bcrypt.hash(req.body.password, 12);
    }

    try {
      await prisma.user.update({ where: { id }, data });
    } catch (err: any) {
      if (err.code === 'P2002') throw new AppError(400, 'Username already taken');
      throw err;
    }
    res.status(204).send();
  } catch (err) { next(err); }
});

userRoutes.delete('/:userId', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const id = Number.parseInt(String(req.params.userId));
    if (id === req.user!.id) throw new AppError(400, 'Cannot delete your own account');

    const target = await prisma.user.findUnique({ where: { id } });
    if (target?.role === 'admin' && target.enabled) {
      const otherActiveAdmins = await prisma.user.count({ where: { role: 'admin', enabled: true, id: { not: id } } });
      if (otherActiveAdmins === 0) throw new AppError(400, 'Cannot delete the last active admin');
    }

    await prisma.user.delete({ where: { id } });
    res.status(204).send();
  } catch (err) { next(err); }
});

/** The account a picture is set or removed for. */
async function avatarOwnerId(req: Request): Promise<number> {
  const user = await req.app.locals.prisma.user.findUnique({ where: { id: userIdParam(req.params.userId) }, select: { id: true } });
  if (!user) throw new AppError(404, 'User not found');
  return user.id;
}

userRoutes.put('/:userId/avatar', receiveAvatar, async (req: Request, res: Response, next) => {
  try {
    res.json(await saveAvatar(req.app.locals.prisma, await avatarOwnerId(req), req.file));
  } catch (err) { next(err); }
});

userRoutes.delete('/:userId/avatar', async (req: Request, res: Response, next) => {
  try {
    await removeAvatar(req.app.locals.prisma, await avatarOwnerId(req));
    res.status(204).send();
  } catch (err) { next(err); }
});

// GET /:userId/sessions - active refresh tokens (roughly: logged-in devices/browsers) for this user.
// Each row is one refresh-token "family" member; a session ends when it expires, is rotated away
// on its own (still counts as active in the meantime), or is explicitly revoked below.
userRoutes.get('/:userId/sessions', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const id = Number.parseInt(String(req.params.userId));
    const sessions = await prisma.refreshToken.findMany({
      // Used tokens are kept only to recognise their reuse; each login shows as its current one
      where: { userId: id, replacedBy: null, expiresAt: { gt: new Date() } },
      select: { id: true, createdAt: true, expiresAt: true },
      orderBy: { createdAt: 'desc' },
    });
    res.json(sessions);
  } catch (err) { next(err); }
});

// DELETE /:userId/sessions - revoke all of this user's sessions (force logout everywhere).
userRoutes.delete('/:userId/sessions', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const id = Number.parseInt(String(req.params.userId));
    // Counted as logins, as the list shows them - not the used tokens deleted with them
    const revoked = await prisma.refreshToken.count({ where: { userId: id, replacedBy: null, expiresAt: { gt: new Date() } } });
    await prisma.refreshToken.deleteMany({ where: { userId: id } });
    res.json({ revoked });
  } catch (err) { next(err); }
});

// DELETE /:userId/sessions/:sessionId - revoke a single session.
userRoutes.delete('/:userId/sessions/:sessionId', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const userId = Number.parseInt(String(req.params.userId));
    const sessionId = Number.parseInt(String(req.params.sessionId));
    const session = await prisma.refreshToken.findFirst({ where: { id: sessionId, userId } });
    if (session) await prisma.refreshToken.deleteMany({ where: sameLogin(session) });
    res.status(204).send();
  } catch (err) { next(err); }
});

// GET /:userId/server-access - which TS server connections this user (if 'viewer') can see.
// Meaningless for 'admin' users, who bypass this check entirely (see middleware/server-access.ts) -
// still readable/settable either way so switching a user's role back to 'viewer' later doesn't
// silently strand them with no access at all.
userRoutes.get('/:userId/server-access', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const id = Number.parseInt(String(req.params.userId));
    const rows = await prisma.userServerAccess.findMany({
      where: { userId: id },
      select: { serverConfigId: true, allVirtualServers: true, virtualServers: { select: { sid: true }, orderBy: { sid: 'asc' } } },
    });
    res.json({
      serverConfigIds: rows.map((r: { serverConfigId: number }) => r.serverConfigId),
      // Per connection: the virtual servers the grant covers, or all of them (utils/vs-access.ts).
      grants: rows.map((r: { serverConfigId: number; allVirtualServers: boolean; virtualServers: { sid: number }[] }) => ({
        serverConfigId: r.serverConfigId, allVirtualServers: r.allVirtualServers, sids: r.virtualServers.map((v) => v.sid),
      })),
    });
  } catch (err) { next(err); }
});

// PUT /:userId/server-access - replace the full set of servers this user can access.
// Body: { grants: [{ serverConfigId, sids: number[] }] } - each virtual server named one by one. A
// connection without WebQuery has no server list to pick from; its grant covers the whole connection.
userRoutes.put('/:userId/server-access', async (req: Request, res: Response, next) => {
  try {
    const id = Number.parseInt(String(req.params.userId));
    const grants = req.body.grants;
    const isId = (n: unknown) => Number.isInteger(n) && (n as number) > 0;
    if (!Array.isArray(grants) || !grants.every((g) => g && isId(g.serverConfigId) && Array.isArray(g.sids) && g.sids.every(isId))) {
      throw new AppError(400, 'grants must be a list of { serverConfigId, sids } with positive whole numbers');
    }
    if (new Set(grants.map((g: { serverConfigId: number }) => g.serverConfigId)).size !== grants.length) {
      throw new AppError(400, 'each server connection may appear once');
    }

    const prisma = req.app.locals.prisma;
    const configs = await prisma.tsServerConfig.findMany({
      where: { id: { in: grants.map((g: { serverConfigId: number }) => g.serverConfigId) } },
      select: { id: true, apiKey: true },
    });
    const withQuery = new Map(configs.map((c: { id: number; apiKey: string | null }) => [c.id, c.apiKey != null]));
    for (const g of grants as { serverConfigId: number; sids: number[] }[]) {
      if (!withQuery.has(g.serverConfigId)) throw new AppError(400, `Server connection ${g.serverConfigId} does not exist`);
      if (withQuery.get(g.serverConfigId) && g.sids.length === 0) throw new AppError(400, 'pick at least one virtual server for each connection');
    }

    await prisma.$transaction([
      prisma.userServerAccess.deleteMany({ where: { userId: id } }),
      ...(grants as { serverConfigId: number; sids: number[] }[]).map((g) => {
        const all = !withQuery.get(g.serverConfigId);
        return prisma.userServerAccess.create({
          data: {
            userId: id, serverConfigId: g.serverConfigId, allVirtualServers: all,
            ...(all ? {} : { virtualServers: { create: [...new Set(g.sids)].map((sid) => ({ sid })) } }),
          },
        });
      }),
    ]);

    res.status(204).send();
  } catch (err) { next(err); }
});
