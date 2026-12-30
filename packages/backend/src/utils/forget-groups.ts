import { TEMP_GROUP_OPEN_STATES } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';

/** A deleted group protects nobody; drops its rows so the lists stay what the server has. */
export async function forgetServerGroups(prisma: PrismaClient, serverConfigId: number, sid: number, sgids: number[]): Promise<void> {
  if (sgids.length === 0) return;
  const where = { serverConfigId, sid, sgid: { in: sgids } };
  await prisma.protectedServerGroup.deleteMany({ where });
  // Deadlines still running stay: a restore brings the members back under a new id, and only a row that is there can be
  // switched to it. Without one they end by themselves (2560). A punishment stays on its moderation case (#703) anyway.
  await prisma.temporaryServerGroup.deleteMany({ where: { ...where, caseId: null, state: { notIn: [...TEMP_GROUP_OPEN_STATES] } } });
}
