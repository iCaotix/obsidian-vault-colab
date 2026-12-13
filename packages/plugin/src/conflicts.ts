import { parseConflictPath } from '@vault-colab/shared';
import { diffComm } from 'node-diff3';

// The resolution of a conflict (design doc: Conflict handling). This file
// compares the file and its conflict copy line by line. It has one choice for
// each difference, and it calculates the text that results from the choices. It
// does not use Obsidian. Thus tests can run it.

export const isConflictCopy = (path: string): boolean => parseConflictPath(path) !== null;

/** The version for a change: the file, the copy, or the two versions together with the file first. */
export type Choice = 'original' | 'copy' | 'both';

/**
 * Lines that are the same in the two versions, or a place where the versions
 * are different. Each line keeps its newline.
 */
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
/** A line without its newline. */
export const bare = (line: string): string => line.replace(ENDING, '');

/**
 * Compares the file and its copy. A different newline character is not a
 * difference. A line that is the same in the two versions comes from the file.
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

/** True if "both" gives a different result than one of the two versions. It is false where one side has no lines. */
export const canTakeBoth = (c: Change): boolean => c.original.length > 0 && c.copy.length > 0;

/** "Both" for all the changes. Where only one side has lines, it is that side. */
export function bothOf(c: Change): Choice {
  if (canTakeBoth(c)) return 'both';
  return c.original.length > 0 ? 'original' : 'copy';
}

/**
 * The text that results from the choices. There is one choice for each change,
 * in sequence. Null if a choice is missing. Lines from the copy get the newline
 * character of the file.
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
  // Add a newline to a line that was the last line but is not the last line now.
  return lines.map((l, i) => (i < lines.length - 1 && !l.endsWith('\n') ? l + eol : l)).join('');
}

/**
 * Keeps the choices after one of the two files changed and was read again. A
 * change that is still the same keeps its choice.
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

/** A part of the text in a change. `changed` tells if the part is missing on the other side. */
export interface Run {
  text: string;
  changed: boolean;
}

/** If one side has more words than this, the view does not show the words that are different. */
const MAX_WORDS = 4000;

/**
 * The words that are different in the two sides of a change. A paragraph is one
 * line in Markdown. Without these marks, one changed word looks like a changed
 * paragraph. If the two sides have very few words in common, there are no
 * marks.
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
    // Two adjacent changed words are one change, together with the space between them.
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

/** Unchanged lines between two changes: the first lines, the last lines, and the number of lines that are not shown. */
export function contextLines(
  lines: readonly string[],
  o: { first: boolean; last: boolean },
  context = 3,
): { head: string[]; skipped: number; tail: string[] } {
  // Before the first change and after the last change, only the lines near the change are necessary.
  const head = o.first ? 0 : context;
  const tail = o.last ? 0 : context;
  // A message about one hidden line uses as much space as the line.
  if (lines.length <= head + tail + 1) return { head: lines.map(bare), skipped: 0, tail: [] };
  return {
    head: lines.slice(0, head).map(bare),
    skipped: lines.length - head - tail,
    tail: lines.slice(lines.length - tail).map(bare),
  };
}
