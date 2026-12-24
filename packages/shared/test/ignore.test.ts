import { describe, expect, it } from 'vitest';
import { gitignorePatterns, ignoreMatcher, mountIgnore } from '../src/ignore.ts';

// A device must ignore all the paths that the service rejects. It must not get
// data about the owner's other folders.

const LIST = [
  '# the repo',
  '.trash/',
  '*.tmp',
  '/.obsidian/workspace*.json',
  'Projects/Trip/drafts/',
  'Projects/*/scratch.md',
  'Projects/Other/secret.md',
  '**/build/',
  '!keep.md',
].join('\n');

describe('gitignorePatterns', () => {
  it('gives the patterns that an ignore list can have, and the other lines', () => {
    const text =
      '\uFEFF# secrets\r\n.obsidian/plugins/*/data.json\r\n\n*.tmp\n/build/\n*.tmp\n!keep.tmp\n[a-c].md\n\\#x\n';
    expect(gitignorePatterns(text)).toEqual({
      patterns: ['.obsidian/plugins/*/data.json', '*.tmp', '/build/'],
      refused: ['!keep.tmp', '[a-c].md', '\\#x'],
    });
    expect(gitignorePatterns('')).toEqual({ patterns: [], refused: [] });
  });

  it('refuses a pattern for all files, because only its exceptions make it useful', () => {
    const { patterns, refused } = gitignorePatterns('*\n/*\n**/*\n!*.md\n.obsidian/*');
    expect(refused).toEqual(['*', '/*', '**/*', '!*.md']);
    expect(patterns).toEqual(['.obsidian/*']);
  });
});

describe('mountIgnore', () => {
  it('is the full list for the full repo, without the patterns that are not available', () => {
    expect(mountIgnore(LIST, '')).toBe(
      [
        '.trash/',
        '*.tmp',
        '/.obsidian/workspace*.json',
        'Projects/Trip/drafts/',
        'Projects/*/scratch.md',
        'Projects/Other/secret.md',
        '**/build/',
      ].join('\n'),
    );
  });

  it('changes patterns to paths in the shared folder, and removes patterns for other folders', () => {
    expect(mountIgnore(LIST, 'Projects/Trip/').split('\n')).toEqual([
      '.trash/',
      '*.tmp',
      '/drafts/',
      '/scratch.md',
      '**/build/',
    ]);
  });

  it('ignores the full mount when a pattern names a folder above it, or the folder of the mount', () => {
    expect(mountIgnore('Projects/', 'Projects/Trip/')).toBe('**');
    expect(mountIgnore('Projects/Tr*', 'Projects/Trip/')).toBe('**');
    expect(mountIgnore('Trip', 'Projects/Trip/')).toBe('**');
  });

  it('ignores on a device all the paths that the service rejects', () => {
    const prefix = 'Projects/Trip/';
    const service = ignoreMatcher(LIST);
    const device = ignoreMatcher(mountIgnore(LIST, prefix));
    for (const path of [
      'Plan.md',
      'drafts/a.md',
      'Day 1/drafts/a.md',
      'scratch.md',
      'Day 1/scratch.md',
      'x.tmp',
      '.trash/old.md',
      'build/out.md',
      'Day 1/build/out.md',
      'secret.md',
    ]) {
      if (service(prefix + path)) expect(device(path), path).toBe(true);
    }
    expect(device('Plan.md')).toBe(false);
    expect(device('Day 1/drafts/a.md')).toBe(false);
    expect(device('secret.md')).toBe(false);
  });
});

describe('a pattern with many wildcards', () => {
  it('matches correctly, and cannot keep the service busy', () => {
    const matcher = ignoreMatcher(`${'*a'.repeat(200)}b`);
    const started = performance.now();
    expect(matcher('a'.repeat(4000))).toBe(false);
    expect(matcher(`folder/${'xa'.repeat(250)}b`)).toBe(true);
    // As a regular expression, this pattern takes many seconds.
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it.each([
    ['a*b*.md', 'x/aXbY.md', true],
    ['a*b*.md', 'a/b.md', false],
    ['/a/**/b?.md', 'a/b1.md', true],
    ['/a/**/b?.md', 'a/x/y/B2.md', true],
    ['/a/**/b?.md', 'x/a/b1.md', false],
    ['**/c*d*/', 'x/cYd/note.md', true],
    ['**/c*d*/', 'x/cYd', false],
  ])('%s on %s', (pattern, path, expected) => {
    expect(ignoreMatcher(pattern)(path)).toBe(expected);
  });
});
