import { parseConflictPath } from '@vault-colab/shared';
import { diffComm } from 'node-diff3';

// Resolving a conflict (design doc: Conflict handling): the file and its
// conflict copy line by line, a choice for each place they differ, and the
// text the choices make. Free of Obsidian, so it can be tested.

export const isConflictCopy = (path: string): boolean => parseConflictPath(path) !== null;

/** Which version a change takes: the file's, the copy's, or both, the file's first. */
export type Choice = 'original' | 'copy' | 'both';

/** Lines the two versions share, or a place where they differ. Each line keeps its line ending. */
export type Part = { kind: 'same'; lines: string[] } | Change;

export interface Change {
  kind: 'change';
  /** Empty when only the copy has lines here. */
  original: string[];
  /** Empty when only the file has lines here. */
  copy: string[];
}

const ENDING = /\r?\n$/;
const splitLines = (text: string) => (text === '' ? [] : text.split(/(?<=\n)/));
/** A line without its ending. */
export const bare = (line: string): string => line.replace(ENDING, '');

/**
 * The file against its copy. Line endings don't count as a difference: a
 * shared line is the file's own.
 */
export function conflictParts(original: string, copy: string): Part[] {
  const [a, b] = [splitLines(original), splitLines(copy)];
  const parts: Part[] = [];
  let [i, j] = [0, 0];
  for (const part of diffComm(a.map(bare), b.map(bare))) {
    if (part.common) {
      parts.push({ kind: 'same', lines: a.slice(i, i + part.common.length) });
      i += part.common.length;
      j += part.common.length;
    } else {
      const change: Change = {
        kind: 'change',
        original: a.slice(i, i + part.buffer1.length),
        copy: b.slice(j, j + part.buffer2.length),
      };
      i += change.original.length;
      j += change.copy.length;
      parts.push(change);
    }
  }
  return parts;
}

export const changesOf = (parts: readonly Part[]): Change[] => parts.filter((p) => p.kind === 'change');

/** Whether "both" says something else than one of the two: not where one side has no lines. */
export const canTakeBoth = (c: Change): boolean => c.original.length > 0 && c.copy.length > 0;

/** "Both" for every change: where only one side has lines, that side. */
export function bothOf(c: Change): Choice {
  if (canTakeBoth(c)) return 'both';
  return c.original.length > 0 ? 'original' : 'copy';
}

/**
 * The text the choices make, one per change in order; null while one is
 * open. Lines from the copy take the file's line ending.
 */
export function resolvedText(parts: readonly Part[], choices: readonly (Choice | null)[]): string | null {
  const lines: string[] = [];
  const all = parts.flatMap((p) => (p.kind === 'same' ? p.lines : [...p.original, ...p.copy]));
  const own = parts.flatMap((p) => (p.kind === 'same' ? p.lines : p.original));
  const eol = (own.some((l) => ENDING.test(l)) ? own : all).some((l) => l.endsWith('\r\n')) ? '\r\n' : '\n';
  let n = 0;
  for (const part of parts) {
    if (part.kind === 'same') {
      lines.push(...part.lines);
      continue;
    }
    const choice = choices[n++] ?? null;
    if (choice === null) return null;
    if (choice !== 'copy') lines.push(...part.original);
    if (choice !== 'original') lines.push(...part.copy.map((l) => l.replace(ENDING, eol)));
  }
  // A last line without its ending that is no longer last gets one.
  return lines.map((l, i) => (i < lines.length - 1 && !l.endsWith('\n') ? l + eol : l)).join('');
}

/**
 * The choices made so far, for the same two files read again after one of
 * them changed: a change that is still there as it was keeps its choice.
 */
export function carryChoices(
  before: readonly Part[],
  choices: readonly (Choice | null)[],
  now: readonly Part[],
): (Choice | null)[] {
  const key = (c: Change) => JSON.stringify([c.original.map(bare), c.copy.map(bare)]);
  const made = new Map<string, (Choice | null)[]>();
  changesOf(before).forEach((c, i) => {
    made.set(key(c), [...(made.get(key(c)) ?? []), choices[i] ?? null]);
  });
  return changesOf(now).map((c) => made.get(key(c))?.shift() ?? null);
}

/** A run of text inside a change, and whether the other side lacks it. */
export interface Run {
  text: string;
  changed: boolean;
}

/** Above this many words a side, a change is shown without the words that differ. */
const MAX_WORDS = 4000;

/**
 * The words in which the two sides of a change differ. A paragraph is one
 * line in Markdown, so without them one changed word looks like a changed
 * paragraph. Sides with little in common are left unmarked.
 */
export function wordRuns(change: Change): { original: Run[]; copy: Run[] } {
  const join = (lines: string[]) => lines.map(bare).join('\n');
  const [a, b] = [join(change.original), join(change.copy)];
  const plain = { original: [{ text: a, changed: false }], copy: [{ text: b, changed: false }] };
  if (!canTakeBoth(change)) return plain;
  const words = (text: string) => text.match(/[\p{L}\p{M}\p{N}_]+|\s+|[^\p{L}\p{M}\p{N}_\s]/gu) ?? [];
  const [wa, wb] = [words(a), words(b)];
  if (wa.length > MAX_WORDS || wb.length > MAX_WORDS) return plain;
  const original: Run[] = [];
  const copy: Run[] = [];
  let shared = 0;
  const add = (runs: Run[], list: string[], changed: boolean) => {
    if (list.length === 0) return;
    const text = list.join('');
    const [before, gap] = [runs.at(-2), runs.at(-1)];
    // Two changed words are one change, with the space between them.
    if (changed && before?.changed && gap && !gap.changed && gap.text.trim() === '') {
      before.text += gap.text + text;
      runs.pop();
    } else runs.push({ text, changed });
  };
  for (const part of diffComm(wa, wb)) {
    if (part.common) {
      shared += part.common.join('').trim().length;
      add(original, part.common, false);
      add(copy, part.common, false);
    } else {
      add(original, part.buffer1, true);
      add(copy, part.buffer2, true);
    }
  }
  return shared * 3 < Math.min(a.length, b.length) ? plain : { original, copy };
}

/** Unchanged lines as shown between changes: the first and last few, and how many are left out. */
export function contextLines(
  lines: readonly string[],
  o: { first: boolean; last: boolean },
  context = 3,
): { head: string[]; skipped: number; tail: string[] } {
  // Nothing before the first change or after the last one needs the far end.
  const head = o.first ? 0 : context;
  const tail = o.last ? 0 : context;
  // One line left out would take as much room as saying so.
  if (lines.length <= head + tail + 1) return { head: lines.map(bare), skipped: 0, tail: [] };
  return {
    head: lines.slice(0, head).map(bare),
    skipped: lines.length - head - tail,
    tail: lines.slice(lines.length - tail).map(bare),
  };
}
