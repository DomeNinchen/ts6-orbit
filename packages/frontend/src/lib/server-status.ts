/**
 * Whether a failed request means the TeamSpeak server did not answer (the backend's code -1). Anything
 * else, like this app's own backend being away or a refused API key, says nothing about the server.
 */
export function isServerOffline(error: unknown): boolean {
  return (error as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code === -1;
}
