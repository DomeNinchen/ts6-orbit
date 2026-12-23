import { isIPv6 } from 'node:net';

/**
 * The `ts3image://` address of a file in a channel's own repository, as a channel banner.
 *
 * Measured with the TS6 client 6.0.0-beta5.3: it loads the picture over the connection it already
 * has, so host and port have no effect (an empty or malformed host does break the address). It
 * percent-decodes `filename` but takes `path` literally, so a folder called "my dir" cannot be
 * named in `path` at all. The whole path therefore goes into `filename`, each name encoded and the
 * slashes between them raw (an encoded slash is not found).
 */
export function channelBannerUrl(host: string, port: string, cid: number, path: string): string {
  const urlHost = isIPv6(host) ? `[${host}]` : encodeURIComponent(host);
  const filename = path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  return `ts3image://${urlHost}?port=${port}&channel=${cid}&path=/&filename=${filename}`;
}

/**
 * The file in channel `cid`'s repository that a banner address points at, whoever wrote it, or null
 * for anything else (a web address, another channel's file). Read the way the client reads it.
 */
export function channelBannerPath(url: string, cid: number): string | null {
  const query = /^ts3image:[^?#]*\?([^#]*)/i.exec(url.trim())?.[1];
  if (!query) return null;
  const param = (name: string) => query.split('&').find((p) => p.startsWith(`${name}=`))?.slice(name.length + 1) ?? '';
  if (param('channel') !== String(cid) || !param('filename')) return null;
  try {
    return `/${[...param('path').split('/'), ...decodeURIComponent(param('filename')).split('/')].filter(Boolean).join('/')}`;
  } catch {
    return null; // a stray "%": the client finds no file either
  }
}
