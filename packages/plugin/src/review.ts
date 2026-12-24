import { extension, type UnsavedFile } from '@vault-collab/shared';
import { diffComm } from 'node-diff3';
import { t, tn } from './i18n/index.ts';
import { isTextPath } from './sync/merge.ts';

// The unsaved changes of files against the branch (docs/design/working-copy.md,
// Reviewing before a save), without Obsidian. Thus tests can run it.

export interface DiffLine {
  kind: ' ' | '-' | '+';
  text: string;
}

/** Unchanged lines that the view does not show. */
export interface Skipped {
  skipped: number;
}

export function lineDiff(before: string, after: string): DiffLine[] {
  const split = (t: string) => (t === '' ? [] : t.replace(/\n$/, '').split('\n'));
  const out: DiffLine[] = [];
  for (const part of diffComm(split(before), split(after))) {
    if (part.common) for (const text of part.common) out.push({ kind: ' ', text });
    else {
      for (const text of part.buffer1) out.push({ kind: '-', text });
      for (const text of part.buffer2) out.push({ kind: '+', text });
    }
  }
  return out;
}

export function withContext(lines: readonly DiffLine[], context = 3): (DiffLine | Skipped)[] {
  const near = lines.map(() => false);
  lines.forEach((l, i) => {
    if (l.kind === ' ') return;
    for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) near[j] = true;
  });
  const out: (DiffLine | Skipped)[] = [];
  let skipped = 0;
  lines.forEach((l, i) => {
    if (near[i]) {
      if (skipped > 0) out.push({ skipped });
      skipped = 0;
      out.push(l);
    } else skipped++;
  });
  if (skipped > 0) out.push({ skipped });
  return out;
}

const IMAGES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif']);

/** Null for a file that Obsidian cannot show as a picture. */
export function imageType(path: string): string | null {
  const ext = extension(path);
  if (!IMAGES.has(ext)) return null;
  return ext === 'svg' ? 'image/svg+xml' : `image/${ext}`;
}

const MORE_TEXT = new Set(['yml', 'yaml', 'js', 'ts', 'html', 'xml', 'tex', 'bib']);

export type Preview =
  | { kind: 'text'; lines: (DiffLine | Skipped)[] }
  | { kind: 'image'; before: Uint8Array | null; after: Uint8Array | null; type: string }
  | { kind: 'other'; before: number | null; after: number | null };

const decoder = new TextDecoder('utf-8', { fatal: true });

/** '' if there is no file. Null when the bytes are not UTF-8 text. */
function text(bytes: Uint8Array | null): string | null {
  if (bytes === null) return '';
  if (bytes.includes(0)) return null;
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

/** If the bytes are not text, the view does not show the file line by line. */
const isShownAsText = (path: string) => isTextPath(path) || MORE_TEXT.has(extension(path));

/** Null when the file is of a different type or is not UTF-8. */
export function textOf(path: string, bytes: Uint8Array): string | null {
  return isShownAsText(path) ? text(bytes) : null;
}

/** requestUrl of Obsidian closes the app on phones and tablets if one request contains a much larger file. */
const MAX_PREVIEW_BYTES = 16 * 1024 * 1024;

/** Reads only versions that it can show, one after the other. For other files, it shows the sizes. */
export async function preview(
  file: Pick<UnsavedFile, 'path' | 'old_sha' | 'new_sha' | 'old_size' | 'new_size'>,
  blob: (sha: string, side: 'old' | 'new') => Promise<Uint8Array>,
): Promise<Preview> {
  const sizes: Preview = { kind: 'other', before: file.old_size, after: file.new_size };
  const type = imageType(file.path);
  if (!type && !isShownAsText(file.path)) return sizes;
  if (Math.max(file.old_size ?? 0, file.new_size ?? 0) > MAX_PREVIEW_BYTES) return sizes;
  const before = file.old_sha ? await blob(file.old_sha, 'old') : null;
  const after = file.new_sha ? await blob(file.new_sha, 'new') : null;
  if (type) return { kind: 'image', before, after, type };
  const [a, b] = [text(before), text(after)];
  return a !== null && b !== null ? { kind: 'text', lines: withContext(lineDiff(a, b)) } : sizes;
}

/** "anna and marcel", with the person who changed the most first. */
export function changedByText(file: UnsavedFile): string {
  const names = file.changed_by.map((c) => c.username);
  if (names.length <= 1) return names[0] ?? '';
  return t('names.and', { list: names.slice(0, -1).join(', '), last: names.at(-1)! });
}

export interface UnsavedGroup {
  mountId: number;
  /** "This vault", or the name of the shared folder. */
  label: string;
  /** '' or `<name>/`. */
  folder: string;
  readOnly: boolean;
  files: UnsavedFile[];
  /** The reason why there is no list. It replaces the files. */
  error?: string;
}

/** The mount paths of the selected files, for each mount. */
export interface UnsavedAction {
  kind: 'save' | 'revert';
  paths: Map<number, string[]>;
  /** '' for the default message of the service. */
  message: string;
}

const firstNames = (names: readonly string[]) =>
  names.slice(0, 10).join(', ') + (names.length > 10 ? t('review.andMore', { n: names.length - 10 }) : '');

/** The files that a restore or an undo did not change. '' if there are none. */
export const keptText = (kept: readonly string[]): string =>
  kept.length > 0 ? tn('history.kept', kept.length, { list: firstNames(kept) }) : '';

/** Shows the first names, and the other users whose changes are also deleted. */
export function revertConfirmText(
  groups: readonly UnsavedGroup[],
  paths: ReadonlyMap<number, readonly string[]>,
  username: string,
): string {
  const others = new Set<string>();
  const names: string[] = [];
  for (const g of groups) {
    const ticked = new Set(paths.get(g.mountId) ?? []);
    for (const f of g.files) {
      if (!ticked.has(f.path)) continue;
      names.push(g.folder + f.path);
      for (const c of f.changed_by) if (c.username !== username) others.add(c.username);
    }
  }
  const count = [...paths.values()].reduce((n, p) => n + p.length, 0);
  const theirs = others.size > 0 ? t('review.includesOthers', { names: [...others].sort().join(', ') }) : '';
  return t('review.revertConfirm', { files: tn('files', count), list: firstNames(names), others: theirs });
}

/** `failed` has one line for each folder where the files are not available. */
export function revertAllPlan(groups: readonly UnsavedGroup[]): { paths: Map<number, string[]>; failed: string[] } {
  const paths = new Map<number, string[]>();
  for (const g of groups) {
    if (!g.readOnly && !g.error && g.files.length > 0) {
      paths.set(
        g.mountId,
        g.files.map((f) => f.path),
      );
    }
  }
  const failed = groups.filter((g) => g.error).map((g) => t('sync.mountError', { label: g.label, error: g.error! }));
  return { paths, failed };
}
