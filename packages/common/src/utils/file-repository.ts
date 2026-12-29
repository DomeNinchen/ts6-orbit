// Paths and timestamps in a TeamSpeak channel's file repository - the things
// `ftgetfilelist`, `ftinitupload` and friends address.
//
// Both sides use these: the frontend to fail early with a readable message,
// the backend as the actual guard before a path ever reaches a ServerQuery
// command. A real TS6 server answers `..` with error 2054 ("invalid file
// path"), verified live, but nothing here relies on the server catching it.

import { utf8Length } from './text-bytes.js';

/** A file or folder name may be at most this long. A real TS6 server accepted
 * a 255-character name and rejected 256 with error 2048 ("invalid file
 * name"); the limit is counted in UTF-8 bytes, the stricter reading. */
export const MAX_FILE_NAME_BYTES = 255;

/** Upper bound for a whole repository path. Not a TeamSpeak figure (a real
 * TS6 server took a 262-character path without complaint) - just a ceiling
 * that no real folder tree reaches. */
export const MAX_REPOSITORY_PATH_LENGTH = 2048;

export type RepositoryPathProblem =
  | 'empty'
  | 'not-absolute'
  | 'control-character'
  | 'backslash'
  | 'slash-in-name'
  | 'empty-segment'
  | 'dot-segment'
  | 'name-too-long'
  | 'path-too-long'
  | 'windows-name';

/** A name TeamSpeak 6 refuses since 6.0.0-beta15 (2054 "invalid file path" on
 * ftinitupload, ftcreatedir and ftrenamefile; beta14 took them), measured on a
 * real server: one of `: * ? " < > |`, a trailing dot or space, or a Windows
 * device name before the first dot whatever the case and extension (`nul.tar.gz`,
 * `CON .txt`, `COM0`, `COM¹`, `CONIN$`). `CONSOLE`, `x.CON`, `.hidden` pass. */
function isRefusedWindowsName(name: string): boolean {
  if (/[:*?"<>|]/.test(name) || /[. ]$/.test(name)) return true;
  const base = name.split('.')[0].replace(/ +$/, '');
  return /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9¹²³])$/i.test(base);
}

/** C0 and C1 controls, DEL, the Unicode line and paragraph separators, and the
 * bidi override/isolate controls. The last group is what lets a name like
 * "photo<RLO>gnp.exe" display as "photoexe.png"; there is no legitimate reason
 * for any of these in a file name.
 *
 * Checked by character code rather than with a regular expression on purpose:
 * the line and paragraph separators (U+2028/U+2029) end a line inside a
 * JavaScript regex literal, which is exactly how a first version of this check
 * broke the compiled package with a syntax error. */
function isForbiddenCharacter(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function hasForbiddenCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    if (isForbiddenCharacter(value.charCodeAt(index))) return true;
  }
  return false;
}

/** Check a single new file or folder name (one about to be created). Returns
 * the first problem, or null. Paths of things that already exist go through
 * {@link checkRepositoryPath} only, so a file an older server stored under a
 * name TS6 now refuses can still be listed, downloaded and deleted. */
export function checkFileName(name: string): RepositoryPathProblem | null {
  if (!name) return 'empty';
  if (name === '.' || name === '..') return 'dot-segment';
  if (name.includes('/')) return 'slash-in-name';
  if (name.includes('\\')) return 'backslash';
  if (hasForbiddenCharacter(name)) return 'control-character';
  if (utf8Length(name) > MAX_FILE_NAME_BYTES) return 'name-too-long';
  if (isRefusedWindowsName(name)) return 'windows-name';
  return null;
}

/** Check an absolute repository path such as `/photos/2024/a.jpg`. The root
 * `/` is only accepted when `allowRoot` is set (listing a directory), never as
 * the target of an upload, download or delete. Returns the first problem, or
 * null. */
export function checkRepositoryPath(path: string, { allowRoot = false } = {}): RepositoryPathProblem | null {
  if (!path) return 'empty';
  if (path[0] !== '/') return 'not-absolute';
  if (path.length > MAX_REPOSITORY_PATH_LENGTH) return 'path-too-long';
  if (path === '/') return allowRoot ? null : 'empty';
  if (hasForbiddenCharacter(path)) return 'control-character';
  if (path.includes('\\')) return 'backslash';
  for (const segment of path.slice(1).split('/')) {
    if (segment === '') return 'empty-segment';
    if (segment === '.' || segment === '..') return 'dot-segment';
    if (utf8Length(segment) > MAX_FILE_NAME_BYTES) return 'name-too-long';
  }
  return null;
}

/** `/` + `a.txt` -> `/a.txt`, `/photos` + `a.txt` -> `/photos/a.txt`. */
export function joinRepositoryPath(directory: string, name: string): string {
  return directory === '/' ? `/${name}` : `${directory}/${name}`;
}

/** `/photos/2024/a.jpg` -> `{ directory: '/photos/2024', name: 'a.jpg' }`. */
export function splitRepositoryPath(path: string): { directory: string; name: string } {
  const index = path.lastIndexOf('/');
  return { directory: index <= 0 ? '/' : path.slice(0, index), name: path.slice(index + 1) };
}

/** Largest image the preview loads: it is read into memory on the server and
 * again in the browser, so a bigger one is only offered as a download. */
export const PREVIEW_MAX_BYTES = 10 * 1024 * 1024;

const PREVIEW_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'jpe', 'jfif', 'gif', 'bmp', 'webp']);

/** Does the name look like one of the five image formats every browser draws on
 * its own (PNG, JPEG, GIF, BMP, WebP)? Only decides whether the Files page
 * offers a preview button - the backend never goes by the name, it looks at the
 * bytes, so a file called `photo.png` that is not an image is refused there. */
export function isPreviewableImageName(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot > 0 && PREVIEW_IMAGE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

/**
 * `ftgetfilelist` reports `datetime` in whatever unit the server build uses:
 * seconds in the TS3 documentation, milliseconds on a real TS6 server
 * (`1790704889930` while the clock read `1790704890` s), and `ftgetfileinfo`
 * on the same server returns nanoseconds. The magnitudes are far enough apart
 * (seconds stay below 1e11 until the year 5138, milliseconds have been above
 * 1e11 since 1973) that the unit can be read off the number itself.
 *
 * Returns milliseconds since the epoch, or 0 when the value is missing.
 */
export function normalizeFileDatetime(raw: number | string | null | undefined): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1e15) return Math.round(value / 1e6); // nanoseconds
  if (value >= 1e11) return Math.round(value); // milliseconds
  return Math.round(value * 1000); // seconds
}
