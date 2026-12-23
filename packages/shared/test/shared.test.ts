import { describe, expect, it } from 'vitest';
import {
  applyEdits,
  caseCollisions,
  classify,
  conflictPath,
  gitBlobSha,
  isCutConflictName,
  normalizeFolderPath,
  normalizeRelPath,
  PathError,
  parseConflictPath,
  parseSetupLink,
  rebaseText,
  setupLink,
  textEdits,
  toHex,
  toMountPath,
  toRepoPath,
} from '../src/index.ts';

const enc = new TextEncoder();

describe('gitBlobSha', () => {
  it('matches git hash-object', async () => {
    // printf 'hello\n' | git hash-object --stdin
    expect(await gitBlobSha(enc.encode('hello\n'))).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    // git hash-object /dev/null
    expect(await gitBlobSha(new Uint8Array())).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
  });
});

describe('toHex', () => {
  it('gives two lowercase digits for each byte, with the native function and without it', () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    const expected = Array.from({ length: 256 }, (_, i) => '0123456789abcdef'[i >> 4]! + '0123456789abcdef'[i & 15]!);
    expect(toHex(all)).toBe(expected.join(''));
    expect(toHex(all.subarray(250, 253))).toBe('fafbfc');
  });
});

describe('normalizeRelPath', () => {
  it('accepts usual paths and normalizes them to NFC', () => {
    expect(normalizeRelPath('Projects/Trip/Packing.md')).toBe('Projects/Trip/Packing.md');
    expect(normalizeRelPath('.obsidian/app.json')).toBe('.obsidian/app.json');
    expect(normalizeRelPath('.gitignore')).toBe('.gitignore');
    const nfd = 'München.md';
    expect(normalizeRelPath(nfd)).toBe('München.md');
  });

  it.each([
    '',
    '/etc/passwd',
    'a//b',
    'a/',
    './a',
    'a/../b',
    '..',
    'a\\b',
    'a\0b',
    '.git/config',
    'x/.GIT/config',
    '.git./config',
    '.git /hooks/x',
    '.g‌it/config',
    'x/GIT~1/config',
    '.git::$INDEX_ALLOCATION/config',
  ])('rejects %j', (p) => {
    expect(() => normalizeRelPath(p)).toThrow(PathError);
  });
});

describe('conversion of mount paths', () => {
  it('adds and removes the prefix of share folders', () => {
    const prefix = normalizeFolderPath('Projects/Trip');
    expect(prefix).toBe('Projects/Trip/');
    expect(toRepoPath(prefix, 'Packing.md')).toBe('Projects/Trip/Packing.md');
    expect(toMountPath(prefix, 'Projects/Trip/Maps/a.png')).toBe('Maps/a.png');
    expect(toMountPath(prefix, 'Projects/Other.md')).toBeNull();
    expect(() => toRepoPath(prefix, '../Secret.md')).toThrow(PathError);
  });

  it('uses an empty prefix for the root', () => {
    expect(normalizeFolderPath('')).toBe('');
    expect(toRepoPath('', 'a.md')).toBe('a.md');
  });
});

describe('caseCollisions', () => {
  it('puts paths in a group when only the letter case is different', () => {
    expect(caseCollisions(['A.md', 'a.md', 'b.md'])).toEqual([['A.md', 'a.md']]);
  });
});

describe('conflictPath', () => {
  const day = new Date(2026, 10, 21, 0, 30);
  const bytes = (path: string) => new TextEncoder().encode(path.slice(path.lastIndexOf('/') + 1)).length;

  it('uses the local date and time, also immediately after midnight', () => {
    expect(conflictPath('Notes/Plan.md', 'anna', day)).toBe('Notes/Plan (conflict 2026-11-21 00-30-00 anna).md');
    expect(conflictPath('Plan.md', 'anna', new Date(2026, 10, 21, 23, 30, 5), 1)).toBe(
      'Plan (conflict 2026-11-21 23-30-05 anna 2).md',
    );
  });

  it('cuts a long name, so that a file system accepts the copy', () => {
    const emoji = '\u{1F3D5}';
    for (const name of [
      `${'a'.repeat(252)}.md`,
      `${emoji.repeat(63)}.md`,
      `${'ü'.repeat(126)}.md`,
      `x.${'y'.repeat(250)}`,
    ]) {
      const original = `Notes/${name}`;
      const copies = [0, 1, 2].map((n) => conflictPath(original, 'jenny@jennys-server.example', day, n));
      expect(new Set(copies).size).toBe(3);
      for (const copy of copies) {
        expect(bytes(copy)).toBeLessThanOrEqual(255);
        expect(copy).not.toContain('\uFFFD');
        expect(parseConflictPath(copy)?.username).toBe('jenny@jennys-server.example');
        expect(isCutConflictName(copy, original) || !name.endsWith('.md'), copy).toBe(true);
      }
    }
  });

  it('finds the original of a cut name only in the same folder, and only for a long name', () => {
    const long = `${'a'.repeat(252)}.md`;
    const copy = conflictPath(`Notes/${long}`, 'anna', day);
    expect(isCutConflictName(copy, `Notes/${long}`)).toBe(true);
    expect(isCutConflictName(copy, `Other/${long}`)).toBe(false);
    expect(isCutConflictName(copy, `Notes/${'a'.repeat(252)}.txt`)).toBe(false);
    expect(isCutConflictName(copy, 'Notes/b.md')).toBe(false);
    expect(isCutConflictName('Plan (conflict 2026-11-21 10-20-30 anna).md', 'Plan B.md')).toBe(false);
  });
});

describe('classify', () => {
  const B = 'b'.repeat(40);
  const L = 'c'.repeat(40);
  const R = 'd'.repeat(40);

  // The table in docs/design/sync.md, row by row.
  it.each([
    [B, B, B, 'none'],
    [B, L, B, 'push-update'],
    [B, B, R, 'pull'],
    [B, L, L, 'record-base'],
    [B, L, R, 'merge'],
    [B, null, B, 'push-delete'],
    [B, B, null, 'delete-local'],
    [B, null, R, 'pull'],
    [B, L, null, 'push-create'],
    [B, null, null, 'drop-base'],
    [null, L, null, 'push-create'],
    [null, null, R, 'pull'],
    [null, L, R, 'merge'],
    [null, L, L, 'record-base'],
    [null, null, null, 'none'],
  ] as const)('base %s, local %s, remote %s -> %s', (base, local, remote, action) => {
    expect(classify(base, local, remote)).toBe(action);
  });
});

describe('rebaseText', () => {
  it('accepts changes to different lines from the two sides', () => {
    expect(rebaseText('a\nb\nc\n', 'A\nb\nc\n', 'a\nb\nC\n')).toBe('A\nb\nC\n');
  });

  it('keeps the two versions of a line that the two sides changed, with the local version first', () => {
    expect(rebaseText('a\nb\nc\n', 'a\nlocal\nc\n', 'a\nremote\nc\n')).toBe('a\nlocal\nremote\nc\n');
  });

  it('keeps only one copy of a line that the two sides added at the same position', () => {
    const base = '# Route\nNorth.\n';
    const live = '# Route\nNorth.\nThen inland. (Alice)\n';
    const device = '# Route\nNorth.\nThen inland. (Alice)\nAfter the restart. (Bob)\n';
    expect(rebaseText(base, device, live)).toBe(device);
    expect(rebaseText('a\nb\n', 'a\nX\nb\n', 'a\nX\nY\nb\n')).toBe('a\nX\nY\nb\n');
  });

  it('does not add a base line again if one side changed it, adjacent to a line that the other side added', () => {
    expect(rebaseText('a\nb\n', 'a\nb, edited\n', 'a\nb\nlive\n')).toBe('a\nb, edited\nlive\n');
    expect(rebaseText('a\nb\n', 'a\nlive\nb\n', 'a\nb, edited\n')).toBe('a\nlive\nb, edited\n');
  });

  it('gives an edit of a line priority over its deletion', () => {
    expect(rebaseText('a\nx\nb\n', 'a\nb\n', 'a\nx, edited\nb\n')).toBe('a\nx, edited\nb\n');
  });

  it('keeps a local line without a newline apart from the remote line', () => {
    expect(rebaseText('a\nb', 'a\nlocal', 'a\nremote')).toBe('a\nlocal\nremote');
  });
});

describe('textEdits', () => {
  it('changes one text into the other, and changes only the lines that are different', () => {
    const from = 'keep\nold\nkeep too\ngone\n';
    const to = 'keep\nnew\nkeep too\nadded\nmore\n';
    const edits = textEdits(from, to);
    expect(applyEdits(from, edits)).toBe(to);
    expect(edits.every((e) => !from.slice(e.index, e.index + e.remove).includes('keep'))).toBe(true);
    expect(edits.map((e) => e.index)).toEqual([...edits.map((e) => e.index)].sort((a, b) => b - a));
  });

  it('accepts empty texts', () => {
    expect(applyEdits('', textEdits('', 'new\n'))).toBe('new\n');
    expect(applyEdits('old\n', textEdits('old\n', ''))).toBe('');
    expect(textEdits('same\n', 'same\n')).toEqual([]);
  });
});

describe('setup links', () => {
  const code = 'Abc_def-0123456789xyzXYZ';

  it('contain the service and the code, and the parser accepts the full link or only the code', () => {
    const link = setupLink('https://collab.example.org:8443/', code);
    expect(link).toBe(`obsidian://vault-collab-setup?service=https%3A%2F%2Fcollab.example.org%3A8443%2F&code=${code}`);
    expect(parseSetupLink(link)).toEqual({ service: 'https://collab.example.org:8443/', code });
    expect(parseSetupLink(`  ${code}\n`)).toEqual({ service: null, code });
  });

  it('reject all other text: other links, other actions, and codes that are too short or not valid', () => {
    expect(parseSetupLink('https://collab.example.org/?code=Abc_def-0123456789')).toBeNull();
    expect(parseSetupLink(`obsidian://open?vault=x&code=${code}`)).toBeNull();
    expect(parseSetupLink('obsidian://vault-collab-setup?service=x&code=short')).toBeNull();
    expect(parseSetupLink('obsidian://vault-collab-setup?code=has%20a%20space%20in%20it%20yes')).toBeNull();
    expect(parseSetupLink('a code with spaces in it')).toBeNull();
  });
});
