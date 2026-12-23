import { conflictPath, parseConflictPath } from '@vault-collab/shared';
import { describe, expect, it } from 'vitest';
import {
  bothOf,
  type Choice,
  carryChoices,
  changesOf,
  conflictParts,
  contextLines,
  isConflictCopy,
  resolvedText,
  wordRuns,
} from '../src/conflicts.ts';
import { isStructured, parses } from '../src/sync/merge.ts';

const resolve = (a: string, b: string, ...choices: (Choice | null)[]) => resolvedText(conflictParts(a, b), choices);

describe('the name of a conflict copy', () => {
  it('gives the file, the day and the user for all names that conflictPath makes', () => {
    const date = new Date('2026-12-12T10:00:00Z');
    for (const original of ['Plan.md', 'A/B (draft)/Plan v1.2.md', 'README', '.hidden', 'Trip/Map (conflict).png']) {
      for (const username of ['bob', 'a.b-c_d', '12', 'jenny@jennys-server.example']) {
        for (const attempt of [0, 1, 11]) {
          const copy = conflictPath(original, username, date, attempt);
          expect(parseConflictPath(copy), copy).toEqual({ original, day: '2026-12-12', username });
          expect(isConflictCopy(copy)).toBe(true);
        }
      }
    }
  });

  it('can also be a name without the time', () => {
    for (const mark of ['2026-12-11 bob', '2026-12-11 bob 2']) {
      expect(parseConflictPath(`Plan (conflict ${mark}).md`), mark).toEqual({
        original: 'Plan.md',
        day: '2026-12-11',
        username: 'bob',
      });
    }
  });

  it('gives the first copy for a copy of a copy', () => {
    const name = 'Plan (conflict 2026-12-11 bob) (conflict 2026-12-12 alice).md';
    expect(parseConflictPath(name)?.original).toBe('Plan (conflict 2026-12-11 bob).md');
  });

  it('is not a usual name with parentheses, and not a file in a folder with such a name', () => {
    for (const path of ['Plan (draft).md', 'Plan (conflict).md', 'A (conflict 2026-12-11 bob)/Plan.md', 'A/x.md']) {
      expect(isConflictCopy(path), path).toBe(false);
    }
  });
});

describe('resolvedText', () => {
  const a = '# Packing\n\n- tent\n- stove\n- map\n';
  const b = '# Packing\n\n- small tent\n- stove\n- map\n- rope\n';

  it('uses the selected version for each change', () => {
    expect(changesOf(conflictParts(a, b))).toHaveLength(2);
    expect(resolve(a, b, 'original', 'original')).toBe(a);
    expect(resolve(a, b, 'copy', 'copy')).toBe(b);
    expect(resolve(a, b, 'original', 'copy')).toBe('# Packing\n\n- tent\n- stove\n- map\n- rope\n');
    expect(resolve(a, b, 'both', 'copy')).toBe('# Packing\n\n- tent\n- small tent\n- stove\n- map\n- rope\n');
  });

  it('is incomplete until all the changes have a choice', () => {
    expect(resolve(a, b, 'original', null)).toBeNull();
    expect(resolve(a, b, 'original')).toBeNull();
  });

  it('gives each version again byte for byte, with a newline at the end and without it', () => {
    for (const [x, y] of [
      ['', 'a\n'],
      ['a', 'b'],
      ['a\nb', 'a\nc\n'],
      ['a\n\n\nb\n', 'a\nb\n'],
      ['a\r\nb\r\n', 'a\r\nc\r\n'],
    ] as const) {
      const n = changesOf(conflictParts(x, y)).length;
      expect(resolve(x, y, ...Array<Choice>(n).fill('original'))).toBe(x);
      expect(resolve(x, y, ...Array<Choice>(n).fill('copy'))).toBe(y);
    }
  });

  it('never joins two lines when the first one was the last line of its file', () => {
    expect(resolve('a', 'b', 'both')).toBe('a\nb');
    expect(resolve('x\na', 'x\nb\n', 'both')).toBe('x\na\nb\n');
  });

  it('keeps the newline characters of the file, and does not show them as a difference', () => {
    expect(conflictParts('a\r\nb\r\n', 'a\nb')).toEqual([{ kind: 'same', lines: ['a\r\n', 'b\r\n'] }]);
    expect(resolve('a\r\nb\r\n', 'a\nc\n', 'both')).toBe('a\r\nb\r\nc\r\n');
  });
});

describe('bothOf', () => {
  it('uses the side that has lines when the other side has none', () => {
    expect(changesOf(conflictParts('a\nb\n', 'a\n')).map(bothOf)).toEqual(['original']);
    expect(changesOf(conflictParts('a\n', 'a\nb\n')).map(bothOf)).toEqual(['copy']);
    expect(changesOf(conflictParts('a\n', 'b\n')).map(bothOf)).toEqual(['both']);
  });
});

describe('carryChoices', () => {
  it('keeps the choice of a change that is still there, and asks again for a new or different change', () => {
    const before = conflictParts('1\nx\n2\ny\n3\n', '1\nX\n2\nY\n3\n');
    // At the same time, there is a new line before the first change, and the second change is different.
    const now = conflictParts('0\n1\nx\n2\nyy\n3\n', '1\nX\n2\nY\n3\n');
    expect(carryChoices(before, ['copy', 'both'], now)).toEqual([null, 'copy', null]);
  });

  it('identifies equal changes by their sequence', () => {
    const parts = conflictParts('x\n-\nx\n', 'y\n-\ny\n');
    expect(carryChoices(parts, ['copy', null], parts)).toEqual(['copy', null]);
  });
});

describe('wordRuns', () => {
  const runs = (a: string, b: string) => wordRuns(changesOf(conflictParts(a, b))[0]!);

  it('marks the words that are different in a paragraph, and loses no text', () => {
    const { original, copy } = runs('We leave on Friday at noon.\n', 'We leave on Saturday at noon.\n');
    expect(original.filter((r) => r.changed).map((r) => r.text)).toEqual(['Friday']);
    expect(copy.filter((r) => r.changed).map((r) => r.text)).toEqual(['Saturday']);
    expect(copy.map((r) => r.text).join('')).toBe('We leave on Saturday at noon.');
  });

  it('marks adjacent changed words as one change', () => {
    const { original, copy } = runs(
      'Everyone brings a sleeping bag and two torches.\n',
      'Everyone brings a sleeping bag and a torch.\n',
    );
    expect(original.filter((r) => r.changed).map((r) => r.text)).toEqual(['two torches']);
    expect(copy.filter((r) => r.changed).map((r) => r.text)).toEqual(['a torch']);
  });

  it('marks nothing where the sides have few words in common, or where one side is empty', () => {
    expect(runs('Bring the tent\n', 'Nobody knows\n').original).toEqual([{ text: 'Bring the tent', changed: false }]);
    expect(runs('', 'new\n').copy).toEqual([{ text: 'new', changed: false }]);
  });
});

describe('contextLines', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `${i}\n`);

  it('shows three lines adjacent to each change, and counts the other lines', () => {
    const middle = contextLines(lines, { first: false, last: false });
    expect(middle).toEqual({ head: ['0', '1', '2'], skipped: 4, tail: ['7', '8', '9'] });
    expect(contextLines(lines, { first: true, last: false })).toEqual({ head: [], skipped: 7, tail: ['7', '8', '9'] });
    expect(contextLines(lines, { first: false, last: true })).toEqual({ head: ['0', '1', '2'], skipped: 7, tail: [] });
    expect(contextLines(lines.slice(0, 7), { first: false, last: false }).skipped).toBe(0);
  });
});

describe('parses', () => {
  it('rejects an incorrect combination of a canvas or a Base, and accepts all text', () => {
    const yaml = (text: string) => {
      if (text.includes('\t')) throw new Error('tab');
    };
    expect(parses('a.canvas', '{"nodes":[}', yaml)).toBe(false);
    expect(parses('a.canvas', '{"nodes":[]}', yaml)).toBe(true);
    expect(parses('a.base', 'a:\tb', yaml)).toBe(false);
    expect(parses('a.md', '{', yaml)).toBe(true);
    expect([isStructured('a.canvas'), isStructured('a.md')]).toEqual([true, false]);
  });
});
