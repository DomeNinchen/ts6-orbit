/** The first group of an export file that cannot be created, so that nothing of the file is: its place in the file and, if that is not what is wrong, its name. */
export function brokenGroup(groups: unknown[]): { number: number; name?: string } | null {
  for (const [i, entry] of groups.entries()) {
    const { name, permissions } = (entry ?? {}) as { name?: unknown; permissions?: unknown };
    if (typeof name !== 'string' || !name.trim()) return { number: i + 1 };
    if (permissions != null && !Array.isArray(permissions)) return { number: i + 1, name };
  }
  return null;
}
