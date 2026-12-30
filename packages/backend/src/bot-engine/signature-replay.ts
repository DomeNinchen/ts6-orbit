import type { PrismaClient } from '../generated/prisma/client.js';
import { WEBHOOK_SIGNATURE_WINDOW_MS } from './trigger-match.js';

// The check reads the hex digits in either case and ignores blanks around them, so all of those are one signature.
const keyOf = (flowId: number, nodeId: string, signature: string) => `${flowId}:${nodeId}:${signature.trim().toLowerCase()}`;

/**
 * Notes a signature webhookSignatureCheck accepted for this trigger; false when it was used before. Kept in the database
 * until its timestamp is out of date, so a recorded call sent again is refused after a restart as well (#701). Written before
 * the flow starts, and an error here refuses the call: rather one call lost than one run twice.
 */
export async function firstUseOfSignature(prisma: PrismaClient, flowId: number, nodeId: string, signature: string, nowMs: number): Promise<boolean> {
  const key = keyOf(flowId, nodeId, signature);
  try {
    // Long enough to outlive the timestamp: up to one window ahead of now, plus one behind.
    await prisma.usedWebhookSignature.create({ data: { key, expiresAt: new Date(nowMs + 2 * WEBHOOK_SIGNATURE_WINDOW_MS) } });
    return true;
  } catch (err: any) {
    if (err?.code === 'P2002') return false;
    throw err;
  }
}

/** Forgets the signature of a call whose flow did not start, so that the caller can send the same call again. */
export async function releaseSignature(prisma: PrismaClient, flowId: number, nodeId: string, signature: string): Promise<void> {
  await prisma.usedWebhookSignature.deleteMany({ where: { key: keyOf(flowId, nodeId, signature) } });
}
