import { diff3Merge, diffIndices } from 'node-diff3';

// Merges and changes of text, for the sync, the working copy and the live
// documents.

/** Each line keeps its line ending. Thus a join gives the same text again. */
function lines(text: string): string[] {
  return text === '' ? [] : text.split(/(?<=\n)/);
}

/**
 * Three-way merge, line by line. Null if the two sides changed the same lines.
 * The two versions then become a file and its conflict copy
 * (docs/design/sync.md, Conflict handling).
 */
export function mergeClean(base: string, local: string, remote: string): string | null {
  const merged: string[] = [];
  for (const region of diff3Merge(lines(local), lines(base), lines(remote), { excludeFalseConflicts: true })) {
    if (!region.ok) return null;
    merged.push(...region.ok);
  }
  return merged.join('');
}

/** Delete `remove` characters at `index`, then insert `insert` there. */
export interface TextEdit {
  index: number;
  remove: number;
  insert: string;
}

/**
 * The splices that change `from` into `to`. The last splice is first, thus each
 * index stays valid. They do not include lines that did not change. Thus cursors
 * and concurrent edits in that text stay in position.
 */
export function textEdits(from: string, to: string): TextEdit[] {
  const a = lines(from);
  const b = lines(to);
  const offsets = [0];
  for (const line of a) offsets.push(offsets.at(-1)! + line.length);
  return diffIndices(a, b)
    .map(({ buffer1: [start, length], buffer2Content }) => ({
      index: offsets[start]!,
      remove: offsets[start + length]! - offsets[start]!,
      insert: buffer2Content.join(''),
    }))
    .reverse();
}

/** The result is the same as in a Y.Text. */
export function applyEdits(text: string, edits: readonly TextEdit[]): string {
  let out = text;
  for (const e of edits) out = out.slice(0, e.index) + e.insert + out.slice(e.index + e.remove);
  return out;
}
