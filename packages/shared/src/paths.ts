// Path rules shared by the plugin and the service (design doc: Access rules,
// "Path check"). Paths are always relative, use "/" and are NFC-normalised.

export class PathError extends Error {
  readonly path: string;

  constructor(message: string, path: string) {
    super(`${message}: ${JSON.stringify(path)}`);
    this.name = 'PathError';
    this.path = path;
  }
}

/** Characters that HFS+ leaves out when it compares names, as Git lists them. */
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/**
 * Whether a file system could open the name as `.git`, in which Git finds
 * commands to run: in any letter case; on macOS with invisible characters in
 * it; on Windows with dots or spaces after it, as a stream (`.git::…`), or by
 * its short name `git~1`.
 */
function isDotGit(segment: string): boolean {
  const name = segment
    .replace(HFS_IGNORED, '')
    .replace(/:.*$/s, '')
    .replace(/[. ]+$/, '')
    .toLowerCase();
  return name === '.git' || name === 'git~1';
}

/**
 * Validate and normalise a relative file path.
 *
 * Rejects empty segments, "." and "..", a leading "/", backslashes, NUL and
 * any segment that some file system takes for ".git" (isDotGit).
 */
export function normalizeRelPath(path: string): string {
  if (typeof path !== 'string' || path.length === 0) throw new PathError('empty path', String(path));
  if (path.includes('\0')) throw new PathError('NUL in path', path);
  if (path.includes('\\')) throw new PathError('backslash in path', path);
  if (path.startsWith('/')) throw new PathError('absolute path', path);
  const normalized = path.normalize('NFC');
  for (const segment of normalized.split('/')) {
    if (segment === '') throw new PathError('empty segment', path);
    if (segment === '.' || segment === '..') throw new PathError('dot segment', path);
    if (isDotGit(segment)) throw new PathError('.git segment', path);
  }
  return normalized;
}

/**
 * Whether a path passes normalizeRelPath. For paths that come out of a Git
 * tree, where anyone with push access can write entries named `..` or `.git`.
 */
export function isValidRelPath(path: string): boolean {
  try {
    normalizeRelPath(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalise a folder path as stored for a share: no leading slash, always a
 * trailing one ("Projects/Trip/"). The empty string means the repo root.
 */
export function normalizeFolderPath(path: string): string {
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
  if (trimmed === '') return '';
  return `${normalizeRelPath(trimmed)}/`;
}

/** Map a mount-relative path to a repo path under `prefix` (a normalised folder path). */
export function toRepoPath(prefix: string, mountPath: string): string {
  const rel = normalizeRelPath(mountPath);
  const full = prefix + rel;
  if (!full.startsWith(prefix)) throw new PathError('escapes the mount', mountPath);
  return full;
}

/** Map a repo path back to a mount-relative path, or null when it lies outside `prefix`. */
export function toMountPath(prefix: string, repoPath: string): string | null {
  if (!repoPath.startsWith(prefix)) return null;
  const rel = repoPath.slice(prefix.length);
  return rel === '' ? null : rel;
}

/** True when `path` is `folder` itself or lies below it. `folder` has no trailing slash. */
export function isInFolder(folder: string, path: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

/** The top-level folder of a path, or null for a file at the root. */
export function topLevelFolder(path: string): string | null {
  const i = path.indexOf('/');
  return i === -1 ? null : path.slice(0, i);
}

/**
 * Groups of paths that differ only in letter case. A case-insensitive file
 * system (macOS, Windows) cannot hold more than one path of a group.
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

/** A file's extension in lower case, without the dot; '' for none, and for a name that starts with its only dot. */
export function extension(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

/** A Markdown note: the only kind of file that goes live (design doc: Live co-editing). */
export const isMarkdown = (path: string): boolean => extension(path) === 'md';

/**
 * Where the losing side of a conflict goes, next to the file (design doc:
 * Conflict handling): "Notes/Plan.md" -> "Notes/Plan (conflict 2026-11-21 anna).md".
 */
export function conflictPath(path: string, username: string, date: Date, attempt = 0): string {
  const slash = path.lastIndexOf('/');
  const dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot <= 0 ? [name, ''] : [name.slice(0, dot), name.slice(dot)];
  const day = date.toISOString().slice(0, 10);
  const counter = attempt > 0 ? ` ${attempt + 1}` : '';
  return `${dir}${stem} (conflict ${day} ${username}${counter})${ext}`;
}

/** What a conflict copy's name says: the file it is a copy of, the day, and whose version it holds. */
export interface ConflictName {
  original: string;
  day: string;
  username: string;
}

/** The counter of a second copy on the same day follows the username, which never has a space. */
const CONFLICT_NAME = /^(.+) \(conflict (\d{4}-\d{2}-\d{2}) ([^()/\s]+)(?: \d+)?\)(\.[^./]*)?$/s;

/** The reverse of conflictPath; null for a path that is no conflict copy. A copy of a copy names that copy. */
export function parseConflictPath(path: string): ConflictName | null {
  const name = CONFLICT_NAME.exec(path);
  if (!name || name[1]!.endsWith('/')) return null;
  return { original: name[1]! + (name[4] ?? ''), day: name[2]!, username: name[3]! };
}
