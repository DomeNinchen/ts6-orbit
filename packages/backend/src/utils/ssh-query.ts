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

/** Turn an SSH-availability failure into a 400 that says which of the two it is,
 * and leave every other error untouched. Not a 502: the frontend takes that for a restarting backend. */
export function toSshAppError(err: any): any {
  if (err?.message === SSH_REQUIRED_MESSAGE) return new AppError(400, SSH_REQUIRED_MESSAGE);
  if (err?.message?.includes('SSH not connected')) return new AppError(400, SSH_UNREACHABLE_MESSAGE);
  return err;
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
    parseInt(String(req.params.configId)),
    parseInt(String(req.params.sid)),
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
      throw new TSApiError(parseInt(match[1]), match[2]);
    }
    throw err;
  }

  if (!rawResponse.trim()) return [];
  return parseQueryResponse(rawResponse);
}
