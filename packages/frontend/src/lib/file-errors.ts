import type { TFunction } from 'i18next';
import type { RepositoryPathProblem } from '@ts6/common';
import type { DirectoryResult } from '@/api/files.api';

/** Text for a problem the shared path checks (`@ts6/common`) found in a name. */
export function pathProblemMessage(problem: RepositoryPathProblem, t: TFunction): string {
  return t(`pages.files.problem.${problem}`);
}

/** Does the name hold a character outside ASCII (umlauts, accents, CJK, emoji ...)? */
export function hasNonAscii(name: string): boolean {
  for (let index = 0; index < name.length; index++) {
    if (name.charCodeAt(index) > 0x7f) return true;
  }
  return false;
}

/** Which of the backend's two SSH refusals (utils/ssh-query.ts) a request got: no login stored, or no connection with it. */
export function sshProblem(err: any): 'missing' | 'unreachable' | null {
  const message = err?.response?.data?.error;
  if (typeof message !== 'string' || !message.includes('SSH')) return null;
  return message.includes('SSH credentials are not configured') ? 'missing' : 'unreachable';
}

/** Reasons that need nothing but their text: TeamSpeak's own numbers, and the codes of the backend's files.routes.ts and ssh-query.ts. */
const REASON_KEYS: Record<number | string, string> = {
  768: 'pages.files.errors.channelGone',
  2050: 'pages.files.errors.exists',
  2051: 'pages.files.errors.notFound',
  2568: 'pages.files.errors.noPermission',
  FILE_GONE: 'pages.files.errors.notFound',
  FOLDER_GONE: 'pages.files.errors.folderGone',
  FOLDER_NOT_CREATED: 'pages.files.errors.folderNotCreated',
  TARGET_EXISTS: 'pages.files.errors.targetExists',
  TARGET_CHANNEL_GONE: 'pages.files.errors.targetChannelGone',
  TARGET_FOLDER_GONE: 'pages.files.errors.targetFolderGone',
  QUERY_TIMEOUT: 'pages.files.errors.queryTimeout',
  QUERY_LOST: 'pages.files.errors.queryLost',
};

/**
 * Readable text for a failed request against the Files API. TeamSpeak's own
 * status numbers arrive as `code` (see the backend's TSApiError) and are the
 * ones seen on a real TS6 server while building this: 2050 "file already
 * exists", 2051 "file not found", 2048 "invalid file name", 2054 "invalid file
 * path" and 2052 "file input/output error".
 *
 * `fileName` lets a refusal of a name with umlauts or other non-ASCII
 * characters be explained as what it almost certainly is: a TS6 server on Linux
 * that cannot store such names (it reports 2054 or 2052 for them, verified live).
 */
export function fileErrorMessage(err: any, t: TFunction, fileName?: string): string {
  const response = err?.response;
  if (!response) return t('pages.files.errors.network');

  const data = response.data;
  const code = typeof data === 'object' ? data?.code : undefined;

  if (code !== undefined && REASON_KEYS[code]) {
    // TeamSpeak names what the channel asks for (i_ft_needed_file_delete_power); what the login lacks is i_ft_file_delete_power
    const permission = data.failedPermission?.replace(/^i_ft_needed_/, 'i_ft_') ?? '?';
    return t(REASON_KEYS[code], { folder: data.details, permission });
  }
  if ((code === 2048 || code === 2052 || code === 2054) && fileName && hasNonAscii(fileName)) {
    return t('pages.files.errors.nonAscii');
  }
  if (code === 2052) return t('pages.files.errors.io');
  if (code === 2054) return t('pages.files.errors.invalidPath');
  if (code === 2048) return t('pages.files.errors.invalidName');

  // 413 from this app's own API carries a JSON body; a reverse proxy's does not
  if (response.status === 413) {
    return typeof data === 'object' ? t('pages.files.errors.tooLarge') : t('pages.files.errors.proxyTooLarge');
  }

  const message = typeof data === 'object' ? (data?.details || data?.error) : undefined;
  const ssh = sshProblem(err);
  if (ssh) return t(ssh === 'missing' ? 'pages.files.unavailableSsh' : 'pages.files.sshConnectFailed');
  // The app's own errors put a sentence in `error` and the technical detail in `details`;
  // TeamSpeak's carry a `code` and say "TeamSpeak API Error" in `error`, which tells nobody anything
  if (typeof data === 'object' && code === undefined && data?.error && data?.details) {
    return `${data.error} (${data.details})`;
  }
  // The backend keeps an unexpected error to itself and its log
  if (response.status === 500) return t('pages.files.errors.internal');
  return message || t('pages.files.errors.noReason', { status: response.status });
}

/**
 * Readable text for a folder the backend could not make while a folder was being
 * uploaded (one answer of `filesApi.ensureDirectories`). TeamSpeak reports a file
 * of the folder's name being in the way as 2050 too, which `fileErrorMessage`
 * would call "a file with this name already exists" - true, but not what a
 * folder's owner needs to hear.
 */
export function folderErrorMessage(result: DirectoryResult, t: TFunction): string {
  if (result.code === 2050) return t('pages.files.errors.folderBlocked');
  if (result.code === undefined) return t('pages.files.errors.folderFailed');
  return fileErrorMessage({ response: { data: { code: result.code, error: result.error } } }, t, result.dirname);
}

/**
 * Readable text for a failed preview. The backend refuses a file that is not a
 * picture it can show (415), one that is too large (413: too many bytes, or too
 * many pixels) and a flood of previews at once (429).
 */
export function previewErrorMessage(err: any, t: TFunction): string {
  const status = err?.response?.status;
  if (status === 404) return t('pages.files.errors.notFound');
  if (status === 415) return t('pages.files.preview.notAnImage');
  if (status === 413) return t('pages.files.preview.tooLarge');
  if (status === 429) return t('pages.files.preview.busy');
  return fileErrorMessage(err, t);
}

/** Is this the "a file with that name is already there" refusal? */
export function isAlreadyExists(err: any): boolean {
  return err?.response?.data?.code === 2050;
}
