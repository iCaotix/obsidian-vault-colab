import { describe, expect, it } from 'vitest';
import {
  applyEdits,
  caseCollisions,
  classify,
  gitBlobSha,
  normalizeFolderPath,
  normalizeRelPath,
  PathError,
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
  it('gives two lowercase digits per byte, natively or not', () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    const expected = Array.from({ length: 256 }, (_, i) => '0123456789abcdef'[i >> 4]! + '0123456789abcdef'[i & 15]!);
    expect(toHex(all)).toBe(expected.join(''));
    expect(toHex(all.subarray(250, 253))).toBe('fafbfc');
  });
});

describe('normalizeRelPath', () => {
  it('accepts ordinary paths and normalises to NFC', () => {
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

describe('mount path mapping', () => {
  it('prefixes and strips share folders', () => {
    const prefix = normalizeFolderPath('Projects/Trip');
    expect(prefix).toBe('Projects/Trip/');
    expect(toRepoPath(prefix, 'Packing.md')).toBe('Projects/Trip/Packing.md');
    expect(toMountPath(prefix, 'Projects/Trip/Maps/a.png')).toBe('Maps/a.png');
    expect(toMountPath(prefix, 'Projects/Other.md')).toBeNull();
    expect(() => toRepoPath(prefix, '../Secret.md')).toThrow(PathError);
  });

  it('treats the root as an empty prefix', () => {
    expect(normalizeFolderPath('')).toBe('');
    expect(toRepoPath('', 'a.md')).toBe('a.md');
  });
});

describe('caseCollisions', () => {
  it('groups paths that differ only in case', () => {
    expect(caseCollisions(['A.md', 'a.md', 'b.md'])).toEqual([['A.md', 'a.md']]);
  });
});

describe('classify', () => {
  const B = 'b'.repeat(40);
  const L = 'c'.repeat(40);
  const R = 'd'.repeat(40);

  // The table in the design doc, row by row.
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
  it('takes changes to separate lines from both sides', () => {
    expect(rebaseText('a\nb\nc\n', 'A\nb\nc\n', 'a\nb\nC\n')).toBe('A\nb\nC\n');
  });

  it('keeps both versions of a line both sides changed, the local one first', () => {
    expect(rebaseText('a\nb\nc\n', 'a\nlocal\nc\n', 'a\nremote\nc\n')).toBe('a\nlocal\nremote\nc\n');
  });

  it('keeps a line both sides added at the same place once', () => {
    const base = '# Route\nNorth.\n';
    const live = '# Route\nNorth.\nThen inland. (Alice)\n';
    const device = '# Route\nNorth.\nThen inland. (Alice)\nAfter the restart. (Bob)\n';
    expect(rebaseText(base, device, live)).toBe(device);
    expect(rebaseText('a\nb\n', 'a\nX\nb\n', 'a\nX\nY\nb\n')).toBe('a\nX\nY\nb\n');
  });

  it('does not bring back a base line one side changed, next to a line the other added', () => {
    expect(rebaseText('a\nb\n', 'a\nb, edited\n', 'a\nb\nlive\n')).toBe('a\nb, edited\nlive\n');
    expect(rebaseText('a\nb\n', 'a\nlive\nb\n', 'a\nb, edited\n')).toBe('a\nlive\nb, edited\n');
  });

  it('lets an edit of a line win over its deletion', () => {
    expect(rebaseText('a\nx\nb\n', 'a\nb\n', 'a\nx, edited\nb\n')).toBe('a\nx, edited\nb\n');
  });

  it('keeps a local line without a newline apart from the remote one', () => {
    expect(rebaseText('a\nb', 'a\nlocal', 'a\nremote')).toBe('a\nlocal\nremote');
  });
});

describe('textEdits', () => {
  it('turns one text into the other, touching only lines that changed', () => {
    const from = 'keep\nold\nkeep too\ngone\n';
    const to = 'keep\nnew\nkeep too\nadded\nmore\n';
    const edits = textEdits(from, to);
    expect(applyEdits(from, edits)).toBe(to);
    expect(edits.every((e) => !from.slice(e.index, e.index + e.remove).includes('keep'))).toBe(true);
    expect(edits.map((e) => e.index)).toEqual([...edits.map((e) => e.index)].sort((a, b) => b - a));
  });

  it('handles empty texts', () => {
    expect(applyEdits('', textEdits('', 'new\n'))).toBe('new\n');
    expect(applyEdits('old\n', textEdits('old\n', ''))).toBe('');
    expect(textEdits('same\n', 'same\n')).toEqual([]);
  });
});

describe('setup links', () => {
  const code = 'Abc_def-0123456789xyzXYZ';

  it('carry the service and the code, and read back from the whole link or the code alone', () => {
    const link = setupLink('https://colab.example.org:8443/', code);
    expect(link).toBe(`obsidian://vault-colab-setup?service=https%3A%2F%2Fcolab.example.org%3A8443%2F&code=${code}`);
    expect(parseSetupLink(link)).toEqual({ service: 'https://colab.example.org:8443/', code });
    expect(parseSetupLink(`  ${code}\n`)).toEqual({ service: null, code });
  });

  it('take nothing else: other links, other actions, short or odd codes', () => {
    expect(parseSetupLink('https://colab.example.org/?code=Abc_def-0123456789')).toBeNull();
    expect(parseSetupLink(`obsidian://open?vault=x&code=${code}`)).toBeNull();
    expect(parseSetupLink('obsidian://vault-colab-setup?service=x&code=short')).toBeNull();
    expect(parseSetupLink('obsidian://vault-colab-setup?code=has%20a%20space%20in%20it%20yes')).toBeNull();
    expect(parseSetupLink('a code with spaces in it')).toBeNull();
  });
});
