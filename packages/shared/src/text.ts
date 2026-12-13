import { diff3Merge, diffComm, diffIndices } from 'node-diff3';

// Text changes for live documents (design doc: Live co-editing). They are
// necessary when Git changed an open document, and when a device adds offline
// edits.

/** Divide a text into lines. Each line keeps its line ending. Thus a join gives the same text again. */
function lines(text: string): string[] {
  return text === '' ? [] : text.split(/(?<=\n)/);
}

/** For each line of `side`: true when it is a line of `base` that the side kept, false when the side added it. */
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
 * the two sides changed the same lines, the result keeps all the lines that one
 * side added. The sequence does not change, and the local lines are first. If
 * the two sides added the same line, the result contains it one time. If one
 * side changed or deleted a base line, the other side does not add it again.
 *
 * Thus a live document does not lose the text of any user. A device that
 * received some live edits before it went offline does not add them a second
 * time.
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
  // Add a newline to a line that was the last line but is not the last line now.
  return merged.map((line, i) => (i < merged.length - 1 && !line.endsWith('\n') ? `${line}\n` : line)).join('');
}

/**
 * Three-way merge of `local` and `remote` against `base`, line by line. It is
 * successful only if the two sides changed different lines. If not, the result
 * is null. It is for a working copy that follows a changed branch (design doc:
 * Working copy and Save). There, an overlap becomes a conflict copy.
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
 * The splices that change `from` into `to`. The last splice is first, thus each
 * index stays valid. The function compares line by line. It does not delete and
 * insert text that did not change. Thus cursors and concurrent edits in that
 * text stay in position.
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

/** Apply the edits from textEdits to a string. The result is the same as in a Y.Text. */
export function applyEdits(text: string, edits: readonly TextEdit[]): string {
  let out = text;
  for (const e of edits) out = out.slice(0, e.index) + e.insert + out.slice(e.index + e.remove);
  return out;
}
