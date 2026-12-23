// Path rules that the plugin and the service share (docs/design/security.md,
// Path check). Paths are always relative, use "/" and are in NFC form.

export class PathError extends Error {
  readonly path: string;

  constructor(message: string, path: string) {
    super(`${message}: ${JSON.stringify(path)}`);
    this.name = 'PathError';
    this.path = path;
  }
}

/** Characters that HFS+ ignores when it compares names, as Git lists them. */
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/**
 * True if a file system can open the name as `.git`, where Git finds commands
 * to run. This is possible with any letter case. On macOS, the name can contain
 * invisible characters. On Windows, the name can have dots or spaces after it,
 * can be a stream (`.git::…`), or can be the short name `git~1`.
 */
function isDotGit(segment: string): boolean {
  const name = segment
    .replace(HFS_IGNORED, '')
    .replace(/:.*$/s, '')
    .replace(/[. ]+$/, '')
    .toLowerCase();
  return name === '.git' || name === 'git~1';
}

/** Throws a PathError for a path that the path check rejects. */
export function normalizeRelPath(path: string): string {
  if (typeof path !== 'string' || path.length === 0) throw new PathError('empty path', String(path));
  if (path.includes('\0')) throw new PathError('the path contains NUL', path);
  if (path.includes('\\')) throw new PathError('the path contains a backslash', path);
  if (path.startsWith('/')) throw new PathError('absolute path', path);
  const normalized = path.normalize('NFC');
  for (const segment of normalized.split('/')) {
    if (segment === '') throw new PathError('empty segment', path);
    if (segment === '.' || segment === '..') throw new PathError('dot segment', path);
    if (isDotGit(segment)) throw new PathError('.git segment', path);
  }
  return normalized;
}

/** For paths from a Git tree, where persons with push access can write entries with the name `..` or `.git`. */
export function isValidRelPath(path: string): boolean {
  try {
    normalizeRelPath(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The form that a share uses: no slash at the start, and always a slash at the
 * end ("Projects/Trip/"). The empty string is the repo root.
 */
export function normalizeFolderPath(path: string): string {
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
  if (trimmed === '') return '';
  return `${normalizeRelPath(trimmed)}/`;
}

/** `prefix` is a normalized folder path. */
export function toRepoPath(prefix: string, mountPath: string): string {
  const rel = normalizeRelPath(mountPath);
  const full = prefix + rel;
  if (!full.startsWith(prefix)) throw new PathError('the path is outside the mount', mountPath);
  return full;
}

/** Null when the path is outside `prefix`. */
export function toMountPath(prefix: string, repoPath: string): string | null {
  if (!repoPath.startsWith(prefix)) return null;
  const rel = repoPath.slice(prefix.length);
  return rel === '' ? null : rel;
}

/** `folder` has no slash at the end. */
export function isInFolder(folder: string, path: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

/** Null for a file at the root. */
export function topLevelFolder(path: string): string | null {
  const i = path.indexOf('/');
  return i === -1 ? null : path.slice(0, i);
}

/**
 * Groups of paths where the only difference is the letter case. A file system
 * that ignores letter case (macOS, Windows) can hold only one path of a group.
 */
export function caseCollisions(paths: Iterable<string>): string[][] {
  const byKey = new Map<string, string[]>();
  for (const p of paths) {
    const key = p.toLowerCase();
    const list = byKey.get(key);
    if (list) list.push(p);
    else byKey.set(key, [p]);
  }
  return [...byKey.values()].filter((group) => group.length > 1);
}

/** In lower case, without the dot. '' also if the only dot is at the start of the name. */
export function extension(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

/** Only a Markdown note can be live (docs/design/live-editing.md). */
export const isMarkdown = (path: string): boolean => extension(path) === 'md';

/** The longest name of a file on the usual file systems of Linux, Android and macOS, in UTF-8. */
const MAX_NAME_BYTES = 255;
const MAX_EXTENSION_BYTES = 32;
const bytesOf = (text: string) => new TextEncoder().encode(text).length;

/** Removes characters at the end, and never a part of a character. */
function cutToBytes(text: string, max: number): string {
  if (bytesOf(text) <= max) return text;
  let cut = '';
  let size = 0;
  for (const char of text) {
    size += bytesOf(char);
    if (size > max) break;
    cut += char;
  }
  return cut.trimEnd();
}

/** In the time zone of the device or of the service. */
function localTime(date: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  // Windows does not permit a colon in a name.
  return `${day} ${two(date.getHours())}-${two(date.getMinutes())}-${two(date.getSeconds())}`;
}

/**
 * The path for the version that does not stay in the file after a conflict
 * (docs/design/sync.md, Conflict handling): "Notes/Plan.md" ->
 * "Notes/Plan (conflict 2026-11-21 14-32-05 anna).md". If the name of the copy
 * is too long for a file system, it contains only the start of the first name.
 */
export function conflictPath(path: string, username: string, date: Date, attempt = 0): string {
  const slash = path.lastIndexOf('/');
  const dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const counter = attempt > 0 ? ` ${attempt + 1}` : '';
  const mark = ` (conflict ${localTime(date)} ${username}${counter})`;
  // If the name must be shorter, a long text after the last dot is not an extension.
  const tooLong = bytesOf(name + mark) > MAX_NAME_BYTES;
  const hasExt = dot > 0 && !(tooLong && bytesOf(name.slice(dot)) > MAX_EXTENSION_BYTES);
  const [stem, ext] = hasExt ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  return `${dir}${cutToBytes(stem, MAX_NAME_BYTES - bytesOf(mark + ext))}${mark}${ext}`;
}

export interface ConflictName {
  original: string;
  day: string;
  username: string;
}

/**
 * The counter of a second copy in the same second comes after the username,
 * which never contains a space. The names of older copies do not contain the time.
 */
const CONFLICT_NAME = /^(.+) \(conflict (\d{4}-\d{2}-\d{2})(?: \d{2}-\d{2}-\d{2})? ([^()/\s]+)(?: \d+)?\)(\.[^./]*)?$/s;

/**
 * True if `path` can be the original of the copy, and the name of the copy
 * contains only the start of its name.
 */
export function isCutConflictName(copy: string, path: string): boolean {
  const original = parseConflictPath(copy)?.original;
  if (!original || path === original || extension(path) !== extension(original)) return false;
  const ext = extension(original);
  const start = ext ? original.slice(0, -ext.length - 1) : original;
  const name = copy.slice(copy.lastIndexOf('/') + 1);
  // A cut name is as long as possible. The last character that did not fit has a maximum of 4 bytes, before spaces.
  return path.startsWith(start) && !path.slice(start.length).includes('/') && bytesOf(name) > MAX_NAME_BYTES - 16;
}

/**
 * The opposite of conflictPath. Null for a path that is not a conflict copy. A
 * copy of a copy gives the name of that copy.
 */
export function parseConflictPath(path: string): ConflictName | null {
  const name = CONFLICT_NAME.exec(path);
  if (!name || name[1]!.endsWith('/')) return null;
  return { original: name[1]! + (name[4] ?? ''), day: name[2]!, username: name[3]! };
}
