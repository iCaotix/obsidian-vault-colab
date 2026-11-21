import { diff3Merge, diffIndices } from 'node-diff3';

// Text changes for live documents (design doc: Live co-editing): when Git
// moved under an open document, and when a device brings offline edits in.

/** Split into lines, each keeping its line ending, so joining restores the text. */
function lines(text: string): string[] {
  return text === '' ? [] : text.split(/(?<=\n)/);
}

/**
 * Three-way merge of `local` and `remote` against `base`, line by line. Where
 * both changed the same lines, both versions are kept, local first: a live
 * document never drops anyone's text.
 */
export function rebaseText(base: string, local: string, remote: string): string {
  let merged = '';
  for (const region of diff3Merge(lines(local), lines(base), lines(remote), { excludeFalseConflicts: true })) {
    if (region.ok) merged += region.ok.join('');
    else {
      const [a, b] = [region.conflict.a.join(''), region.conflict.b.join('')];
      merged += a + (a !== '' && !a.endsWith('\n') && b !== '' ? '\n' : '') + b;
    }
  }
  return merged;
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
