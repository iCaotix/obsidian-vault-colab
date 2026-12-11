import { beforeEach, describe, expect, it } from 'vitest';
import { setLanguage } from '../src/i18n/index.ts';
import { renameAction, shareableRoot, sharedWithYouText } from '../src/shares.ts';
import { mount, owned, vault } from './fixtures.ts';

// Shared folders in this vault (shares.ts).

beforeEach(() => setLanguage('en'));

const root = mount({ id: 1, kind: 'root', repo_id: 7 });
const trip = mount({ id: 2, kind: 'share', name: 'Trip', shared_by: 'alice' });
const books = mount({ id: 3, kind: 'remote', name: 'Books', shared_by: 'jenny@jennys-server', mode: 'ro' });
const notes = vault(root, trip, books);

describe('shareableRoot', () => {
  it("shares a folder of one's own repo, never one inside a shared folder", () => {
    expect(shareableRoot(notes, 'Projects/Garden')).toBe(root);
    expect(shareableRoot(notes, 'Trip/Days')).toBeNull();
    expect(shareableRoot(notes, 'Books')).toBeNull();
    expect(shareableRoot(vault(trip), 'Projects')).toBeNull();
    expect(shareableRoot(null, 'Projects')).toBeNull();
  });
});

describe('renameAction', () => {
  it('renames a shared folder at the top level, and undoes moving it into another folder', () => {
    expect(renameAction(notes, [], 'Trip', 'Holiday', true)).toEqual({ kind: 'rename-mount', mountId: 2 });
    expect(renameAction(notes, [], 'Trip', 'Archive/Trip', true)).toEqual({ kind: 'undo', notice: 'share.topLevel' });
  });

  it("leaves a shared folder's files alone when they move with it, in either event order", () => {
    expect(renameAction(notes, [], 'Trip/Days.md', 'Holiday/Days.md', false)).toEqual({ kind: 'none' });
    expect(
      renameAction(vault(root, { ...trip, name: 'Holiday' }), [], 'Trip/Days.md', 'Holiday/Days.md', false),
    ).toEqual({ kind: 'none' });
  });

  it('undoes moving a folder that holds a folder one shares, while the share is open', () => {
    const open = [owned({ id: 9, path: 'Projects/Garden/', repo_id: 7 })];
    expect(renameAction(notes, open, 'Projects', 'Work', true)).toEqual({ kind: 'undo', notice: 'share.unshareFirst' });
    const stopped = [owned({ id: 9, path: 'Projects/Garden/', repo_id: 7, state: 'revoked' })];
    expect(renameAction(notes, stopped, 'Projects', 'Work', true)).toEqual({ kind: 'none' });
  });

  it("keeps a file's rename for the next sync", () => {
    expect(renameAction(notes, [], 'Projects/a.md', 'Projects/b.md', false)).toEqual({ kind: 'record' });
    expect(renameAction(null, [], 'a.md', 'b.md', false)).toEqual({ kind: 'record' });
  });
});

describe('sharedWithYouText', () => {
  it('lists the folders shared with the user, with their owner and read only', () => {
    expect(sharedWithYouText(notes)).toBe('Trip from alice, Books from jenny@jennys-server (read only)');
    expect(sharedWithYouText(vault(root))).toBe('None');
    expect(sharedWithYouText(null)).toBe('None');
  });
});
