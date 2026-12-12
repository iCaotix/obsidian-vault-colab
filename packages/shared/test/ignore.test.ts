import { describe, expect, it } from 'vitest';
import { ignoreMatcher, mountIgnore } from '../src/ignore.ts';

// A repo's ignore list, as it applies inside a share mount: a device must
// leave out at least what the service refuses, and learns nothing of the
// owner's other folders.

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

describe('mountIgnore', () => {
  it('is the list itself for the whole repo, without what is not supported', () => {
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

  it('turns patterns into the shared folder, and leaves out those elsewhere', () => {
    expect(mountIgnore(LIST, 'Projects/Trip/').split('\n')).toEqual([
      '.trash/',
      '*.tmp',
      '/drafts/',
      '/scratch.md',
      '**/build/',
    ]);
  });

  it('ignores the whole mount when a pattern names a folder above it, or the folder itself', () => {
    expect(mountIgnore('Projects/', 'Projects/Trip/')).toBe('**');
    expect(mountIgnore('Projects/Tr*', 'Projects/Trip/')).toBe('**');
    expect(mountIgnore('Trip', 'Projects/Trip/')).toBe('**');
  });

  it('leaves out on a device at least what the service refuses', () => {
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
    // And no more than that here.
    expect(device('Plan.md')).toBe(false);
    expect(device('Day 1/drafts/a.md')).toBe(false);
    expect(device('secret.md')).toBe(false);
  });
});

describe('a pattern with many wildcards', () => {
  it('matches as one with few, and cannot keep the service busy', () => {
    const matcher = ignoreMatcher(`${'*a'.repeat(200)}b`);
    const started = performance.now();
    expect(matcher('a'.repeat(4000))).toBe(false);
    expect(matcher(`folder/${'xa'.repeat(250)}b`)).toBe(true);
    // As a regular expression, eight wildcards already took ten seconds.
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
