// Shared by the group and channel restore tests. Not a test file itself (no .test.ts), so the runner does not pick it up.

/** A manager database holding only `rows` (per model), whatever is asked for; it remembers restored ids like the real one. */
export function fakePrisma(rows: Record<string, any[]> = {}) {
  const restored: any[] = [];
  const model = (name: string) => (name === 'restoredId'
    ? { findMany: async () => [...restored], create: async ({ data }: any) => { restored.push({ id: restored.length + 1, createdAt: new Date(0), ...data }); } }
    : { findMany: async () => rows[name] ?? [], findUnique: async () => rows[name]?.[0] ?? null });
  return new Proxy({}, { get: (_t, name) => model(String(name)) }) as any;
}

/** What TeamSpeak answers about the virtual server a snapshot is from (or about another one). */
export function serverAnswer(command: string, uid: string): any[] | null {
  if (command === 'serverinfo') return [{ virtualserver_unique_identifier: uid, virtualserver_port: '9987', virtualserver_default_server_group: '8' }];
  return command === 'serverlist' ? [{ virtualserver_id: '1' }] : null;
}
