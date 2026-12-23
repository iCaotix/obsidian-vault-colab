import type { UnsavedFile } from '@vault-collab/shared';
import { describe, expect, it } from 'vitest';
import { setLanguage } from '../src/i18n/index.ts';
import { changedByText, lineDiff, preview, revertAllPlan, revertConfirmText, withContext } from '../src/review.ts';

const file = (path: string, old_sha: string | null, new_sha: string | null, sizes = [1, 1]): UnsavedFile => ({
  path,
  change: old_sha === null ? 'added' : new_sha === null ? 'deleted' : 'changed',
  old_sha,
  new_sha,
  old_size: old_sha === null ? null : sizes[0]!,
  new_size: new_sha === null ? null : sizes[1]!,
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
  it('keeps three lines before and after each change, and counts the lines that it does not show', () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
    const after = before.replace('line 10', 'line ten');
    const shown = withContext(lineDiff(before, after));
    expect(shown[0]).toEqual({ skipped: 7 });
    expect(shown.filter((l) => 'kind' in l && l.kind !== ' ')).toHaveLength(2);
    expect(shown.at(-1)).toEqual({ skipped: 6 });
  });
});

describe('preview', () => {
  it('shows the diff of text, the two versions of an image, and the sizes of other files', async () => {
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
    expect(await preview(file('x.pdf', 'bin', null, [3, 0]), read)).toEqual({ kind: 'other', before: 3, after: null });
    // A .md file that is not UTF-8 text shows its sizes, not a diff.
    expect(await preview(file('odd.md', 'bin', 'n', [3, 4]), read)).toEqual({ kind: 'other', before: 3, after: 4 });
  });

  it('does not read videos, or pictures that are too large for a phone', async () => {
    const read = async (): Promise<Uint8Array> => {
      throw new Error('read');
    };
    const large = 17 * 1024 * 1024;
    for (const path of ['talk.mp4', 'map.png', 'log.txt']) {
      expect(await preview(file(path, null, 'n', [0, large]), read)).toEqual({
        kind: 'other',
        before: null,
        after: large,
      });
    }
  });
});

describe('changedByText', () => {
  it('gives the users who changed a file, with the largest change first', () => {
    const f = file('a.md', 'o', 'n');
    const by = (username: string) => ({ username, author_name: username, bytes: 1, changed_at: '' });
    expect(changedByText({ ...f, changed_by: [by('anna'), by('marcel'), by('jo')] })).toBe('anna, marcel and jo');
    expect(changedByText({ ...f, changed_by: [by('anna')] })).toBe('anna');
    expect(changedByText(f)).toBe('');
  });
});

describe('revertConfirmText', () => {
  const changer = (username: string) => ({ username, author_name: username, bytes: 1, changed_at: '' });
  const group = (mountId: number, folder: string, files: [string, string[]][]) => ({
    mountId,
    label: folder || 'This vault',
    folder,
    readOnly: false,
    files: files.map(([path, by]) => ({ ...file(path, 'a', 'b'), changed_by: by.map(changer) })),
  });

  it('gives the names of the first ten selected files, and the other users whose changes are deleted', () => {
    setLanguage('en');
    const groups = [
      group(1, '', [
        ['a.md', ['alice']],
        ['b.md', ['bob']],
      ]),
      group(2, 'Trip/', [['c.md', ['carl']]]),
    ];
    const text = revertConfirmText(
      groups,
      new Map([
        [1, ['a.md']],
        [2, ['c.md']],
      ]),
      'alice',
    );
    expect(text).toContain('2 files');
    expect(text).toContain('a.md, Trip/c.md');
    expect(text).toContain('This includes changes by carl.');
    expect(text).not.toContain('b.md');
    const many = group(
      1,
      '',
      Array.from({ length: 12 }, (_, i) => [`n${i}.md`, ['alice']] as [string, string[]]),
    );
    const all = revertConfirmText([many], new Map([[1, many.files.map((f) => f.path)]]), 'alice');
    expect(all).toContain('n9.md and 2 more');
    expect(all).not.toContain('includes changes by');
  });
});

describe('revertAllPlan', () => {
  it('includes all the unsaved files of the folders that the user can change, and tells which folders are not available', () => {
    setLanguage('en');
    const groups = [
      { mountId: 1, label: 'This vault', folder: '', readOnly: false, files: [file('a.md', 'x', 'y')] },
      { mountId: 2, label: 'Books', folder: 'Books/', readOnly: true, files: [file('b.md', 'x', 'y')] },
      { mountId: 3, label: 'Trip', folder: 'Trip/', readOnly: false, files: [], error: 'unreachable' },
    ];
    expect(revertAllPlan(groups)).toEqual({ paths: new Map([[1, ['a.md']]]), failed: ['Trip: unreachable'] });
  });
});
