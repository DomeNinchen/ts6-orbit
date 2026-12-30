// Subflows (#41): which flows call which, for the checks on save, switch-on and delete.
import { AppError } from '../middleware/error-handler.js';

/** One flow of a virtual server as these checks see it. */
export interface CallGraphFlow {
  id: number;
  name: string;
  description: string | null;
  kind: string;
  enabled: boolean;
  approvedAt: Date | null;
  flowData: any;
  /** Subflow ids its Call nodes name. */
  calls: number[];
}

/** The subflow ids a flow's Call Subflow nodes name (editor and engine format alike). */
export function calledSubflowIds(flowData: any): number[] {
  const nodes = Array.isArray(flowData?.nodes) ? flowData.nodes : [];
  const ids = nodes
    .map((n: any) => (n.type === 'subflow_call' ? n.config?.subflowId : n.type === 'subflowCall' ? n.data?.subflowId : undefined))
    .map((v: unknown) => Number.parseInt(String(v ?? '')))
    .filter((v: number) => Number.isInteger(v) && v > 0);
  return [...new Set<number>(ids)];
}

/** Every flow of this virtual server, keyed by id. */
export async function loadCallGraph(prisma: any, serverConfigId: number, virtualServerId: number): Promise<Map<number, CallGraphFlow>> {
  const rows = await prisma.botFlow.findMany({
    where: { serverConfigId, virtualServerId },
    select: { id: true, name: true, description: true, kind: true, enabled: true, approvedAt: true, flowData: true },
  });
  const graph = new Map<number, CallGraphFlow>();
  for (const r of rows) {
    let flowData: any = {};
    try { flowData = JSON.parse(r.flowData); } catch { /* calls nothing */ }
    graph.set(r.id, { ...r, flowData, calls: calledSubflowIds(flowData) });
  }
  return graph;
}

/** The subflows `calls` reach, directly or through other subflows (each once). */
export function reachableSubflows(graph: Map<number, CallGraphFlow>, calls: number[]): CallGraphFlow[] {
  const seen = new Map<number, CallGraphFlow>();
  const queue = [...calls];
  while (queue.length) {
    const id = queue.shift()!;
    const flow = graph.get(id);
    if (!flow || seen.has(id)) continue;
    seen.set(id, flow);
    queue.push(...flow.calls);
  }
  return [...seen.values()];
}

/** The flows (of any kind) that reach subflow `id` through their calls. */
export function callersOf(graph: Map<number, CallGraphFlow>, id: number): CallGraphFlow[] {
  return [...graph.values()].filter((f) => f.id !== id && reachableSubflows(graph, f.calls).some((s) => s.id === id));
}

/**
 * A 400 unless every Call node of the flow about to be saved names a subflow of this virtual server, and the
 * calls lead back to the flow itself nowhere (a cycle, his decision 4). `flowId` is null for a new flow.
 */
export function assertSubflowCalls(graph: Map<number, CallGraphFlow>, flowId: number | null, flowData: any): void {
  const calls = calledSubflowIds(flowData);
  for (const id of calls) {
    const target = graph.get(id);
    if (!target || target.kind !== 'subflow') {
      throw new AppError(400, `A Call Subflow node names subflow ${id}, which is not a subflow of this virtual server`, String(id), 'SUBFLOW_NOT_FOUND');
    }
  }
  if (flowId === null) return;
  if (calls.includes(flowId) || reachableSubflows(graph, calls).some((s) => s.calls.includes(flowId))) {
    throw new AppError(400, 'This would make subflows call each other in a circle', undefined, 'SUBFLOW_CYCLE');
  }
}
