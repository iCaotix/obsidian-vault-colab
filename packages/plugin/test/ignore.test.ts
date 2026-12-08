import { describe, expect, it } from 'vitest';
import { defaultIgnore, ignoreMatcher, ignoreProblems } from '../src/sync/ignore.ts';

describe('the ignore list', () => {
  it('ignores the workspace files by default, and nothing else in the config folder', () => {
    const ignored = ignoreMatcher(defaultIgnore('.obsidian'));
    expect(ignored('.obsidian/workspace.json')).toBe(true);
    expect(ignored('.obsidian/workspace-mobile.json')).toBe(true);
    expect(ignored('.obsidian/app.json')).toBe(false);
    expect(ignored('Notes/workspace.json')).toBe(false);
  });

  it('matches a name without a slash at any depth, file or folder', () => {
    const ignored = ignoreMatcher('*.tmp\nnode_modules');
    expect(ignored('a.tmp')).toBe(true);
    expect(ignored('Deep/er/a.TMP')).toBe(true);
    expect(ignored('a.tmp.md')).toBe(false);
    expect(ignored('Code/node_modules/x/index.js')).toBe(true);
  });

  it('anchors a path with a slash at the vault root, and takes a trailing slash as a folder', () => {
    const ignored = ignoreMatcher('/Archive/\nInbox/*.png\nJournal/**/draft.md');
    expect(ignored('Archive/2025/Notes.md')).toBe(true);
    expect(ignored('Archive')).toBe(false);
    expect(ignored('Old/Archive/Notes.md')).toBe(false);
    expect(ignored('Inbox/shot.png')).toBe(true);
    expect(ignored('Inbox/Sub/shot.png')).toBe(false);
    expect(ignored('Journal/draft.md')).toBe(true);
    expect(ignored('Journal/2026/12/draft.md')).toBe(true);
  });

  it('skips comments and blank lines, and names a negation as unsupported', () => {
    expect(ignoreMatcher('# *.md\n\n')('Note.md')).toBe(false);
    expect(ignoreMatcher('[draft] (1).md')('[draft] (1).md')).toBe(true);
    expect(ignoreProblems('*.tmp\n!keep.tmp')).toEqual(['!keep.tmp: negation (!) is not supported']);
  });
});
