import type { TFunction } from 'i18next';
import type { CheckFailure } from '@ts6/common';

// TeamSpeak ServerQuery error codes worth surfacing with a specific message
// instead of TeamSpeak's own few words. Sourced from the
// TS3 ServerQuery error list (https://yat.qa/resources/server-error-codes/,
// dated 2015) - TS6 has not been confirmed to use identical numeric codes,
// so this is a best-effort mapping with a safe fallback to whatever text the
// server actually returned, not an authoritative table. The texts must hold for
// every command that can answer with the code. Below them, the backend's own codes.
const REASON_KEYS: Record<number | string, string> = {
  3: 'errors.ts.nothingChanged', // comes with the message "ok"
  1282: 'errors.ts.duplicateEntry',
  2560: 'errors.ts.invalidGroup',
  2561: 'errors.ts.permAlreadySet',
  2562: 'errors.ts.unknownPermission',
  2564: 'errors.ts.cannotModifyDefaultGroup',
  2565: 'errors.ts.invalidPermValueSize',
  2566: 'errors.ts.invalidPermValue',
  2570: 'errors.ts.insufficientModifyPower',
  3329: 'errors.ts.addressBlocked',
  5120: 'errors.reason.apiKeyScope', // measured on 6.0.0-beta15, already for serverinfo
  PROTECTED_TARGET: 'errors.protectedTarget',
  CONNECTION_UNAVAILABLE: 'errors.reason.connectionUnavailable',
  ROLE_FORBIDDEN: 'errors.reason.roleForbidden',
  ENTRY_GONE: 'errors.reason.entryGone',
  AVATAR_GONE: 'errors.reason.avatarGone',
  ENTRY_EXISTS: 'errors.reason.entryExists',
  SYSTEM_ERROR: 'errors.reason.systemError',
  QUERY_TIMEOUT: 'pages.files.errors.queryTimeout',
  QUERY_LOST: 'pages.files.errors.queryLost',
  BOT_NOT_CONNECTED: 'errors.reason.botNotConnected',
  INVALID_NICKNAME: 'pages.musicBots.botPlayerCard.connection.kind.nickname',
  NO_VIDEO_STREAM: 'errors.reason.noVideoStream',
  VIDEO_STREAM_ACTIVE: 'errors.reason.videoStreamActive',
  VIDEO_STREAM_LIMIT: 'errors.reason.videoStreamLimit',
  VIDEO_STREAM_SERVER_LIMIT: 'errors.reason.videoStreamServerLimit',
  VIDEO_SIDECAR_OUTDATED: 'errors.reason.videoSidecarOutdated',
  VIDEO_PORTS_FULL: 'errors.reason.videoPortsFull',
  VIDEO_STREAM_STOPPED: 'errors.reason.videoStreamStopped',
  LIVE_DISABLED: 'components.live.errors.disabled',
  LIVE_VIDEO_DISABLED: 'components.live.errors.videoDisabled',
  LIVE_OFFLINE: 'components.live.errors.offline',
  SONG_FILE_GONE: 'errors.reason.songFileGone',
  SOURCE_IS_LIVE: 'errors.reason.sourceIsLive',
  MUSIC_BLOCKED_WORD: 'errors.reason.musicBlockedWord',
  MUSIC_BLOCKED_DOMAIN: 'errors.reason.musicBlockedDomain',
  MUSIC_BLOCKED_CHANNEL: 'errors.reason.musicBlockedChannel',
  MUSIC_BLOCKED_URL: 'errors.reason.musicBlockedUrl',
  REQUEST_LIMIT: 'errors.reason.requestLimit',
  QUEUE_LIMIT: 'errors.reason.queueLimit',
  BLOCK_EXISTS: 'errors.reason.blockExists',
  BLOCKLIST_FULL: 'errors.reason.blocklistFull',
  BLOCK_VALUE_LONG: 'errors.reason.blockValueLong',
  BLOCK_WORD_EMPTY: 'errors.reason.blockWordEmpty',
  BLOCK_WORD_WILDCARDS: 'errors.reason.blockWordWildcards',
  BLOCK_DOMAIN_INVALID: 'errors.reason.blockDomainInvalid',
  BLOCK_CHANNEL_INVALID: 'errors.reason.blockChannelInvalid',
  BLOCK_URL_INVALID: 'errors.reason.blockUrlInvalid',
  FAVORITE_GONE: 'portal.favorites.errors.gone',
  PLAY_NOT_ALLOWED: 'portal.favorites.mayNotPlay',
  BOT_GONE: 'portal.favorites.errors.botGone',
  TOO_FAST: 'portal.errors.tooMany',
  CHANNEL_EXISTS: 'portal.channel.errors.exists',
  CHANNEL_GONE: 'portal.channel.errors.gone',
  CHANNEL_OCCUPIED: 'portal.channel.errors.occupied',
  CHANNEL_NAME_TAKEN: 'portal.channel.errors.nameTaken',
  CHANNEL_INVALID: 'portal.channel.errors.invalid',
  CHANNEL_NOT_SET_UP: 'portal.channel.errors.notSetUp',
  CHANNEL_POWER: 'portal.channel.errors.power',
  CHANNEL_REFUSED: 'portal.channel.errors.refused',
  TICKET_GONE: 'portal.tickets.errors.gone',
  TICKET_INVALID: 'portal.tickets.errors.invalid',
  TICKET_LIMIT: 'portal.tickets.errors.limit',
  TICKET_TOO_FAST: 'portal.tickets.errors.tooFast',
  REPORT_INVALID: 'portal.reports.errors.invalid',
  REPORT_NO_CLIENT: 'portal.reports.errors.noClient',
  REPORT_KNOWN: 'portal.reports.errors.known',
  REPORT_LIMIT: 'portal.reports.errors.limit',
  SELF_REPORT: 'portal.reports.errors.self',
  SOURCE_AGE_RESTRICTED: 'errors.reason.sourceAgeRestricted',
  SOURCE_LOGIN_REQUIRED: 'errors.reason.sourceLoginRequired',
  SOURCE_BOT_CHECK: 'errors.reason.sourceBotCheck',
  SOURCE_NOT_FOUND: 'errors.reason.sourceNotFound',
  SOURCE_FAILED: 'errors.reason.sourceFailed',
  YTDLP_MISSING: 'errors.reason.ytDlpMissing',
  COOKIE_FILE_INVALID: 'errors.reason.cookieFileInvalid',
  GITHUB_UNREACHABLE: 'errors.reason.githubUnreachable',
  GITHUB_TOKEN_REJECTED: 'errors.reason.githubTokenRejected',
  GITHUB_RATE_LIMIT: 'errors.reason.githubRateLimit',
  GITHUB_FAILED: 'errors.reason.githubFailed',
  AVATAR_TOO_LARGE: 'errors.reason.avatarTooLarge',
  AVATAR_TOO_MANY_PIXELS: 'errors.reason.avatarTooManyPixels',
  AVATAR_TYPE: 'errors.reason.avatarType',
  AVATAR_UNREADABLE: 'errors.reason.avatarUnreadable',
  OTHER_SERVER: 'errors.reason.otherServer',
  PASSWORDS_UNDECIDED: 'errors.reason.passwordsUndecided',
  MIGRATION_RUNNING: 'errors.reason.migrationRunning',
  QUERY_GROUP: 'errors.reason.queryGroup',
  TEMPLATE_INVALID: 'errors.reason.templateInvalid',
  PACKAGE_CHANGED: 'errors.reason.packageChanged',
  CONFIRM_NAME: 'errors.reason.cleanupName',
  CLEANUP_CHANGED: 'errors.reason.cleanupChanged',
  CLEAR_INCOMPLETE: 'pages.templates.deploy.clear.aborted',
  CLEANUP_BACKUP_FAILED: 'errors.reason.cleanupBackupFailed',
  PACKAGE_INVALID: 'errors.reason.packageInvalid',
  MUSIC_BOT_TWICE: 'errors.reason.musicBotTwice',
  TOO_MANY_CHANNELS: 'errors.reason.tooManyChannels',
  PACKAGE_TOO_LARGE: 'errors.reason.packageTooLarge',
  UNDO_NOT_FOUND: 'errors.reason.undoNotFound',
  UNDO_NOT_YOURS: 'errors.reason.undoNotYours',
  UNDO_DONE: 'errors.reason.undoDone',
  UNDO_RUNNING: 'errors.reason.undoRunning',
  UNDO_EXPIRED: 'errors.reason.undoExpired',
};

/** What really went wrong, for anything that failed: a request to this app's API, or something in the browser itself. */
export function errorReason(err: any, t: TFunction): string {
  const response = err?.response;
  if (!response) {
    // A failed export or an unreadable file says what it was; a request that got no answer has no such words
    if (err?.message && !err.isAxiosError) return err.message;
    return t(err?.code === 'ECONNABORTED' ? 'errors.reason.timeout' : 'pages.permissions.why.error.network');
  }
  const data = response.data;
  if (!data?.error && data?.code === undefined) {
    // Not the backend's JSON: a proxy in front of it answered in its place
    if (response.status === 413) return t('pages.files.errors.proxyTooLarge');
    return [502, 503, 504].includes(response.status)
      ? t('pages.permissions.why.error.network')
      : t('pages.files.errors.noReason', { status: response.status });
  }
  const { code, error, details, failedPermission } = data;
  if (code === 2568 && failedPermission) {
    // TeamSpeak names what the target asks for (i_client_needed_kick_from_server_power); what the login lacks is
    // i_client_kick_from_server_power. i_needed_modify_power_<permission> has no such twin.
    return t('pages.files.errors.noPermission', { permission: failedPermission.replace(/_needed_(?!modify_power_)/, '_') });
  }
  // The backend's TSApiError for a request that never got an answer from TeamSpeak
  if (code === -1) return t('pages.temporaryGroups.notes.unreachable', { detail: details });
  // A limit is reached; the bots behind it that the user may not know are only counted
  if (data.limit && REASON_KEYS[code]) {
    const { max, hidden } = data.limit;
    const names = [details, hidden && t('errors.reason.hiddenBots', { count: hidden })].filter(Boolean).join(', ');
    return t(REASON_KEYS[code], { count: max, names });
  }
  if (REASON_KEYS[code]) return t(REASON_KEYS[code], { names: details, detail: details });
  if (typeof code === 'number') return t('errors.reason.tsRefused', { message: details || error, code });
  // The backend keeps an unexpected error to itself and its log
  if (error === 'Internal server error') return t('pages.files.errors.internal');
  const more = Array.isArray(details) ? details.join('; ') : details;
  return more ? `${error} (${more})` : error;
}

/** The same for a check that ran in the background and kept its reason. */
export const checkFailureReason = (failure: CheckFailure, t: TFunction) => errorReason({ response: { data: failure } }, t);

// TeamSpeak's answers to a change of a server group's members, measured on TS6
const MEMBER_REASON_KEYS: Record<number, string> = {
  2561: 'components.clientGroups.alreadyMember',
  2563: 'components.clientGroups.notMember',
  2564: 'components.clientGroups.defaultGroup',
};

/** `errorReason` for adding a client to a server group or removing it, where some codes mean something of their own. */
export function memberErrorReason(err: any, t: TFunction): string {
  const key = MEMBER_REASON_KEYS[err?.response?.data?.code];
  return key ? t(key) : errorReason(err, t);
}

/**
 * The message for a failed change of a channel's icon. A channel's icon is the channel
 * permission `i_icon_id`, so what goes wrong is nearly always a missing right - and
 * TeamSpeak's own "insufficient client permissions" says too little, because two different
 * checks are in play (both reproduced against a real TS6 server with a restricted account):
 *  - 2568 naming `i_channel_needed_permission_modify_power`: the channel itself asks for more
 *    channel permission modify power than the account has. A channel made through ServerQuery
 *    carries the query admin's 100, so even a regular Server Admin with 75 cannot change it.
 *  - 2570: the account's permission modify power is below what `i_icon_id` needs.
 * The backend passes the permission TeamSpeak names on as `failedPermission`.
 */
export function channelIconErrorMessage(err: any, t: TFunction): string {
  const data = err?.response?.data;
  if (data?.code === 2570) return t('errors.ts.channelIconModifyPower');
  if (data?.code === 2568) {
    const permission = typeof data.failedPermission === 'string' ? data.failedPermission : '';
    if (permission === 'i_channel_needed_permission_modify_power') return t('errors.ts.channelIconChannelPower');
    return permission
      ? t('errors.ts.channelIconMissingPermission', { permission })
      : t('errors.ts.channelIconNoRights');
  }
  return errorReason(err, t);
}
