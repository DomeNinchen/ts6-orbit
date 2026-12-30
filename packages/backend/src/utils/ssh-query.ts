import type { Application, Request } from 'express';
import { parseQueryResponse, tsEscape } from '@ts6/common';
import { AppError, TSApiError } from '../middleware/error-handler.js';
import type { BotEngine } from '../bot-engine/engine.js';

/** Thrown when the server config has no usable SSH login. `ft*` commands
 * are the only reason this app needs SSH for plain request/response work:
 * WebQuery explicitly does not implement them (see doc/server/webquery.md,
 * "the following ServerQuery commands are currently unsupported in WebQuery:
 * ft*, help, login/logout, quit, servernotifyregister/-unregister, use"). */
export const SSH_REQUIRED_MESSAGE =
  'SSH credentials are not configured for this server. File and icon access needs SSH, because the WebQuery HTTP API does not support ft* commands.';

/** An SSH login is stored, but there is no session with it: server down, port closed or login refused. */
export const SSH_UNREACHABLE_MESSAGE =
  'Could not connect to the TeamSpeak server over SSH. Check that it is running, and the SSH port and login in the server settings.';

/** What SshQueryClient rejects a running command with when its connection goes away. */
const CONNECTION_LOST = /^(SSH channel closed|SSH connection closed|Client destroyed|Keepalive timeout)/;

/** Turn a failure of the SSH connection into a 400 that says what happened,
 * and leave every other error untouched. Not a 502: the frontend takes that for a restarting backend. */
export function toSshAppError(err: any): any {
  if (err?.message === SSH_REQUIRED_MESSAGE) return new AppError(400, SSH_REQUIRED_MESSAGE);
  if (err?.message?.includes('SSH not connected')) return new AppError(400, SSH_UNREACHABLE_MESSAGE);
  // Without the client's own message: that one quotes the whole command
  if (err?.message?.startsWith('Command timed out')) return new AppError(400, 'The TeamSpeak server did not answer in time', undefined, 'QUERY_TIMEOUT');
  if (CONNECTION_LOST.test(err?.message)) return new AppError(400, 'The connection to the TeamSpeak server was lost before it answered', undefined, 'QUERY_LOST');
  return err;
}

/**
 * Over SSH a refusal names the missing permission by its number only. Looked up over WebQuery, because an
 * SSH login that lacks permissions may not read their list either; falls back to the number.
 */
async function permissionName(app: Application, configId: number, permid?: string): Promise<string | undefined> {
  if (!permid) return undefined;
  try {
    const list: { permid: unknown; permname: string }[] = await app.locals.connectionPool.getClient(configId).execute(0, 'permissionlist');
    return list.find((permission) => String(permission.permid) === permid)?.permname ?? `id ${permid}`;
  } catch {
    return `id ${permid}`;
  }
}

/**
 * Execute a ServerQuery command via the shared SSH connection (EventBridge).
 * Reuses the same SSH session used for bot events — no extra server slots.
 */
export function sshExecute(
  req: Request,
  command: string,
  params: Record<string, string | number> = {},
): Promise<Record<string, string>[]> {
  return sshExecuteFor(
    req.app,
    Number.parseInt(String(req.params.configId)),
    Number.parseInt(String(req.params.sid)),
    command,
    params,
  );
}

/**
 * Same as {@link sshExecute} for callers that have no request carrying the
 * server in its route parameters - e.g. a download link redeemed later on a
 * route of its own, which has to run the command for the server it was issued for.
 */
export async function sshExecuteFor(
  app: Application,
  configId: number,
  sid: number,
  command: string,
  params: Record<string, string | number> = {},
): Promise<Record<string, string>[]> {
  const engine: BotEngine = app.locals.botEngine;
  if (!engine) throw new AppError(503, 'Bot engine not available');

  const bridge = engine.getEventBridge();

  // Build raw ServerQuery command string
  const paramStr = Object.entries(params)
    .map(([k, v]) => `${k}=${tsEscape(String(v))}`)
    .join(' ');
  const fullCommand = paramStr ? `${command} ${paramStr}` : command;

  let rawResponse: string;
  try {
    rawResponse = await bridge.executeCommand(configId, sid, fullCommand);
  } catch (err: any) {
    // Convert "TS error {code}: {msg}" to TSApiError
    const match = err.message?.match(/^TS error (\d+): (.+)$/);
    if (match) {
      throw new TSApiError(
        Number.parseInt(match[1]),
        match[2],
        await permissionName(app, configId, err.failedPermid),
      );
    }
    throw err;
  }

  if (!rawResponse.trim()) return [];
  return parseQueryResponse(rawResponse);
}
