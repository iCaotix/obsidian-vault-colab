import { diff3Merge, diffComm, diffIndices } from 'node-diff3';

// Text changes for live documents (design doc: Live co-editing): when Git
// moved under an open document, and when a device brings offline edits in.

/** Split into lines, each keeping its line ending, so joining restores the text. */
function lines(text: string): string[] {
  return text === '' ? [] : text.split(/(?<=\n)/);
}

/** For each line of `side`: true when it is a line of `base` the side kept, false when the side added it. */
function keptFromBase(base: readonly string[], side: readonly string[]): boolean[] {
  const kept: boolean[] = [];
  for (const part of diffComm(base, side)) {
    if (part.common) kept.push(...part.common.map(() => true));
    else kept.push(...part.buffer2.map(() => false));
  }
  return kept;
}

/**
 * Three-way merge of `local` and `remote` against `base`, line by line. Where
 * both changed the same lines, every line either side added stays, in order,
 * local first, and a line both have appears once; a base line one side
 * changed or deleted does not come back through the other. So a live
 * document never drops anyone's text, and a device that saw some live edits
 * before it went offline does not bring them in a second time.
 */
export function rebaseText(base: string, local: string, remote: string): string {
  const merged: string[] = [];
  for (const region of diff3Merge(lines(local), lines(base), lines(remote), { excludeFalseConflicts: true })) {
    if (region.ok) {
      merged.push(...region.ok);
      continue;
    }
    const { a, o, b } = region.conflict;
    const [keptA, keptB] = [keptFromBase(o, a), keptFromBase(o, b)];
    let [i, j] = [0, 0];
    for (const part of diffComm(a, b)) {
      if (part.common) {
        merged.push(...part.common);
        i += part.common.length;
        j += part.common.length;
        continue;
      }
      for (const line of part.buffer1) if (!keptA[i++]) merged.push(line);
      for (const line of part.buffer2) if (!keptB[j++]) merged.push(line);
    }
  }
  // A last line without its newline that is no longer last gets one.
  return merged.map((line, i) => (i < merged.length - 1 && !line.endsWith('\n') ? `${line}\n` : line)).join('');
}

/**
 * Three-way merge of `local` and `remote` against `base`, line by line, that
 * succeeds only where the two changed different lines; null when they
 * overlap. For the working copy following a moved branch (design doc: Working
 * copy and Save), where an overlap becomes a conflict copy.
 */
export function mergeClean(base: string, local: string, remote: string): string | null {
  const merged: string[] = [];
  for (const region of diff3Merge(lines(local), lines(base), lines(remote), { excludeFalseConflicts: true })) {
    if (!region.ok) return null;
    merged.push(...region.ok);
  }
  return merged.join('');
}

/** One splice of a text: delete `remove` characters at `index`, then insert `insert` there. */
export interface TextEdit {
  index: number;
  remove: number;
  insert: string;
}

/**
 * The splices that turn `from` into `to`, last first, so each index is still
 * valid when it is applied. Line by line, so text that did not change is never
 * deleted and inserted again, and cursors and concurrent edits in it stay put.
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

/** Apply edits from textEdits to a string; the same as applying them to a Y.Text. */
export function applyEdits(text: string, edits: readonly TextEdit[]): string {
  let out = text;
  for (const e of edits) out = out.slice(0, e.index) + e.insert + out.slice(e.index + e.remove);
  return out;
}
