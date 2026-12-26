/**
 * The client ID of a person whom an execution's trigger data names by nothing else. TeamSpeak hands these IDs out
 * again, and without a unique ID or database ID the backend cannot tell whether it is still the same person.
 */
export function uncheckedClid(triggerData: string | null): string | null {
  let d: Record<string, string> = {};
  try { d = JSON.parse(triggerData || '{}'); } catch { /* nothing to warn of */ }
  if (Number(d.clid) && !d.client_unique_identifier && !d.client_database_id) return d.clid;
  return Number(d.invokerid) && !d.invokeruid ? d.invokerid : null;
}
