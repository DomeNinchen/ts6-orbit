import { Router, Request, Response, NextFunction } from 'express';
import {
  PORTAL_GROUPS_CHANGES_PER_MINUTE,
  portalGroupChangeProblem,
  portalGroupSelection,
  type PortalGroupsView,
  type UiChangeMethod,
} from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { ConnectionPool } from '../ts-client/connection-pool.js';
import { AppError, TSApiError } from '../middleware/error-handler.js';
import { portalClient, readPortalGroups } from '../utils/portal.js';
import { ChangeLimiter, groupBlocked, oneAtATime, readServerGroupFacts, recordPortalChange, temporaryGroupIds, type ServerGroupFacts } from '../utils/portal-groups.js';

// The portal function "Groups" (roadmap #30), mounted behind portalAuth and requirePortalFeature('groups')
// in portal.routes.ts: the signed-in identity sees the groups the admin made selectable and gives itself
// one or takes one away. Only its own database entry (req.portalUser.cldbid) is ever touched.
export const portalGroupRoutes: Router = Router();

export const portalGroupLimiter = new ChangeLimiter(PORTAL_GROUPS_CHANGES_PER_MINUTE, 60_000);

const prismaOf = (req: Request) => req.app.locals.prisma as PrismaClient;
const poolOf = (req: Request) => req.app.locals.connectionPool as ConnectionPool;

/** The selectable groups as they stand for this identity; `memberOf` = its server groups, read live. */
function buildView(req: Request, facts: ServerGroupFacts, temporary: Set<number>, memberOf: number[]): PortalGroupsView {
  const sel = portalGroupSelection(req.portalSettings!);
  return {
    // A ticked group that has since become the default group, protected, or was deleted is left out.
    groups: sel.selectable
      .filter((sgid) => !groupBlocked(facts, sgid))
      .map((sgid) => ({ sgid, name: facts.regular.get(sgid)!, member: memberOf.includes(sgid), temporary: temporary.has(sgid) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    maxSelected: sel.maxSelected,
  };
}

async function readFacts(req: Request) {
  const user = req.portalUser!;
  const client = portalClient(poolOf(req), user.serverConfigId);
  const [facts, temporary] = await Promise.all([
    readServerGroupFacts(prismaOf(req), client, user.serverConfigId, user.sid),
    temporaryGroupIds(prismaOf(req), user),
  ]);
  return { client, facts, temporary };
}

portalGroupRoutes.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { facts, temporary } = await readFacts(req);
    res.json(buildView(req, facts, temporary, req.portalGroups!.map((g) => g.sgid)));
  } catch (err) { next(err); }
});

const NOT_SELECTABLE = () => new AppError(403, 'This group cannot be chosen here', undefined, 'NOT_SELECTABLE');

/** Gives (PUT) or takes away (DELETE) one selectable group, for the signed-in identity only. */
function change(add: boolean) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const user = req.portalUser!;
    const raw = String(req.params.sgid);
    const sgid = /^\d{1,9}$/.test(raw) ? Number(raw) : 0;
    if (sgid < 1) { next(new AppError(400, 'Unknown group')); return; }
    if (!portalGroupLimiter.take(user.id)) {
      next(new AppError(429, 'Too many changes, please wait a minute', undefined, 'TOO_FAST'));
      return;
    }
    const startedAt = Date.now();
    let groupName = '';
    let error: string | null = null;
    // Recorded once the answer is out, whatever it was (his decision 4).
    res.on('finish', () => {
      void recordPortalChange(req, user, { method: (add ? 'PUT' : 'DELETE') as UiChangeMethod, route: '/portal/groups/:sgid', targetId: String(sgid), body: { group: groupName }, httpStatus: res.statusCode, error, startedAt });
    });
    try {
      // One change of an identity at a time, with its groups read again inside: two requests at once
      // would otherwise both pass the "at most N" check on the same old list.
      const view = await oneAtATime(user.id, async () => {
        const { client: main, facts, temporary } = await readFacts(req);
        groupName = facts.regular.get(sgid) ?? '';
        const current = (await readPortalGroups(main, user.sid, user.cldbid)).map((g) => g.sgid);
        // A ticked group that has since become the default group, protected or deleted is not selectable,
        // and does not count towards the limit either.
        const { selectable, maxSelected } = portalGroupSelection(req.portalSettings!);
        const sel = { selectable: selectable.filter((g) => !groupBlocked(facts, g)), maxSelected };
        const problem = portalGroupChangeProblem(sel, current, sgid, add);
        if (problem === 'notSelectable') throw NOT_SELECTABLE();
        if (problem === 'limit') throw new AppError(409, 'You already have as many of these groups as allowed', String(sel.maxSelected), 'LIMIT');
        if (!add && temporary.has(sgid)) throw new AppError(409, 'This group runs out on its own and cannot be taken away here', undefined, 'TEMPORARY');

        // His decision 3: the Bot Identity gives the group when the connection has one (its name shows in
        // TeamSpeak), otherwise the main connection.
        const giver = poolOf(req).getBotClient(user.serverConfigId);
        let result: 'changed' | 'already' = 'changed';
        try {
          await giver.execute(user.sid, add ? 'servergroupaddclient' : 'servergroupdelclient', { sgid, cldbid: user.cldbid });
        } catch (err) {
          if (!(err instanceof TSApiError)) throw err;
          // Measured on beta14: 2561 already a member, 2563 not a member.
          if ((add && err.code === 2561) || (!add && err.code === 2563)) result = 'already';
          // 2568: the giving login lacks the power for this group (his decision B: the reason goes to the log).
          else if (err.code === 2568) {
            console.warn(`[Portal] Group ${sgid} on ${user.serverConfigId}/${user.sid}: the giving connection lacks the power (2568${err.failedPermission ? ` ${err.failedPermission}` : ''})`);
            throw new AppError(409, 'This group cannot be given right now. Please ask an admin.', undefined, 'GROUP_POWER');
          }
          // 2560 deleted group, 2564 default or query group: changed since the checks above.
          else if (err.code === 2560 || err.code === 2564) throw NOT_SELECTABLE();
          else throw err;
        }
        // The change is made: a failing read now must not turn it into an error (answer or change log).
        const after = await readPortalGroups(main, user.sid, user.cldbid)
          .then((gs) => gs.map((g) => g.sgid))
          .catch(() => (add ? [...current, sgid] : current.filter((g) => g !== sgid)));
        return { ...buildView(req, facts, temporary, after), result };
      });
      res.json(view);
    } catch (err: any) {
      error = err instanceof TSApiError ? `TeamSpeak error ${err.code}` : String(err?.code ?? err?.message ?? err);
      next(err);
    }
  };
}

portalGroupRoutes.put('/:sgid', change(true));
portalGroupRoutes.delete('/:sgid', change(false));
