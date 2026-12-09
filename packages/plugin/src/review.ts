import type { UnsavedFile } from '@vault-colab/shared';
import { diffComm } from 'node-diff3';
import { t } from './i18n/index.ts';
import { isTextPath } from './sync/merge.ts';

// What the next Save commits (TODO: Features): a file's unsaved change
// against the branch, line by line for text, both versions of an image, and
// the sizes of anything else. Free of Obsidian, so it can be tested.

export interface DiffLine {
  kind: ' ' | '-' | '+';
  text: string;
}

/** Unchanged lines left out between two changes. */
export interface Skipped {
  skipped: number;
}

/** The lines of `after` against `before`: kept, removed and added. */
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

/** The changed lines with `context` unchanged lines around each, the rest left out. */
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
const MORE_TEXT = new Set(['yml', 'yaml', 'js', 'ts', 'html', 'xml', 'tex', 'bib']);

export type Preview =
  | { kind: 'text'; lines: (DiffLine | Skipped)[] }
  | { kind: 'image'; before: Uint8Array | null; after: Uint8Array | null; type: string }
  | { kind: 'other'; before: number | null; after: number | null };

const decoder = new TextDecoder('utf-8', { fatal: true });

function text(bytes: Uint8Array | null): string | null {
  if (bytes === null) return '';
  if (bytes.includes(0)) return null;
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

/** What a file's change looks like, from its two blobs as `blob` reads them. */
export async function preview(file: UnsavedFile, blob: (sha: string) => Promise<Uint8Array>): Promise<Preview> {
  const [before, after] = await Promise.all([
    file.old_sha ? blob(file.old_sha) : null,
    file.new_sha ? blob(file.new_sha) : null,
  ]);
  const ext = file.path.slice(file.path.lastIndexOf('.') + 1).toLowerCase();
  if (IMAGES.has(ext)) return { kind: 'image', before, after, type: ext === 'svg' ? 'image/svg+xml' : `image/${ext}` };
  if (isTextPath(file.path) || MORE_TEXT.has(ext)) {
    const [a, b] = [text(before), text(after)];
    if (a !== null && b !== null) return { kind: 'text', lines: withContext(lineDiff(a, b)) };
  }
  return { kind: 'other', before: before?.length ?? null, after: after?.length ?? null };
}

/** "anna and marcel", most changed first; empty when nobody is on record. */
export function changedByText(file: UnsavedFile): string {
  const names = file.changed_by.map((c) => c.username);
  if (names.length <= 1) return names[0] ?? '';
  return t('names.and', { list: names.slice(0, -1).join(', '), last: names.at(-1)! });
}
