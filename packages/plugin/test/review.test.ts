import type { UnsavedFile } from '@vault-colab/shared';
import { describe, expect, it } from 'vitest';
import { changedByText, lineDiff, preview, withContext } from '../src/review.ts';

const file = (path: string, old_sha: string | null, new_sha: string | null): UnsavedFile => ({
  path,
  change: old_sha === null ? 'added' : new_sha === null ? 'deleted' : 'changed',
  old_sha,
  new_sha,
  changed_by: [],
});
const blobs = (map: Record<string, string | Uint8Array>) => async (sha: string) => {
  const v = map[sha]!;
  return typeof v === 'string' ? new TextEncoder().encode(v) : v;
};

describe('lineDiff', () => {
  it('marks kept, removed and added lines', () => {
    expect(lineDiff('a\nb\nc\n', 'a\nB\nc\nd\n')).toEqual([
      { kind: ' ', text: 'a' },
      { kind: '-', text: 'b' },
      { kind: '+', text: 'B' },
      { kind: ' ', text: 'c' },
      { kind: '+', text: 'd' },
    ]);
    expect(lineDiff('', 'new\n')).toEqual([{ kind: '+', text: 'new' }]);
  });
});

describe('withContext', () => {
  it('keeps three lines around each change and counts what it leaves out', () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
    const after = before.replace('line 10', 'line ten');
    const shown = withContext(lineDiff(before, after));
    expect(shown[0]).toEqual({ skipped: 7 });
    expect(shown.filter((l) => 'kind' in l && l.kind !== ' ')).toHaveLength(2);
    expect(shown.at(-1)).toEqual({ skipped: 6 });
  });
});

describe('preview', () => {
  it('diffs text, shows both versions of an image, and sizes of anything else', async () => {
    const read = blobs({
      o: 'a\n',
      n: 'a\nb\n',
      img: new Uint8Array([137, 80, 78, 71]),
      bin: new Uint8Array([0, 1, 2]),
    });
    expect(await preview(file('Notes/x.md', 'o', 'n'), read)).toEqual({
      kind: 'text',
      lines: [
        { kind: ' ', text: 'a' },
        { kind: '+', text: 'b' },
      ],
    });
    expect(await preview(file('Maps/route.png', null, 'img'), read)).toMatchObject({
      kind: 'image',
      before: null,
      type: 'image/png',
    });
    expect(await preview(file('x.pdf', 'bin', null), read)).toEqual({ kind: 'other', before: 3, after: null });
    // A .md that is not UTF-8 text gets sizes, not a diff.
    expect(await preview(file('odd.md', 'bin', 'n'), read)).toEqual({ kind: 'other', before: 3, after: 4 });
  });
});

describe('changedByText', () => {
  it('names who changed a file, most first', () => {
    const f = file('a.md', 'o', 'n');
    const by = (username: string) => ({ username, author_name: username, bytes: 1, changed_at: '' });
    expect(changedByText({ ...f, changed_by: [by('anna'), by('marcel'), by('jo')] })).toBe('anna, marcel and jo');
    expect(changedByText({ ...f, changed_by: [by('anna')] })).toBe('anna');
    expect(changedByText(f)).toBe('');
  });
});
