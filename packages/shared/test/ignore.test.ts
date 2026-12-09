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
