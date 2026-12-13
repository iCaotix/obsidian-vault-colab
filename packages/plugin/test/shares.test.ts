import type { MeResponse } from '@vault-colab/shared';
import { describe, expect, it } from 'vitest';
import { folderMarkRule } from '../src/folder-marks.ts';
import {
  folderSharing,
  incomingShares,
  renameAction,
  shareableRoot,
  sharedFolders,
  suggestRecipients,
} from '../src/shares.ts';
import { mount, owned, vault } from './fixtures.ts';

// Shared folders in this vault (shares.ts).

const root = mount({ id: 1, kind: 'root', repo_id: 7 });
const trip = mount({ id: 2, kind: 'share', name: 'Trip', shared_by: 'alice' });
const books = mount({ id: 3, kind: 'remote', name: 'Books', shared_by: 'jenny@jennys-server', mode: 'ro' });
const notes = vault(root, trip, books);

describe('shareableRoot', () => {
  it("accepts a folder of the user's own repo, and never a folder inside a shared folder", () => {
    expect(shareableRoot(notes, 'Projects/Garden')).toBe(root);
    expect(shareableRoot(notes, 'Trip/Days')).toBeNull();
    expect(shareableRoot(notes, 'Books')).toBeNull();
    expect(shareableRoot(vault(trip), 'Projects')).toBeNull();
    expect(shareableRoot(null, 'Projects')).toBeNull();
  });
});

describe('renameAction', () => {
  it('renames a shared folder at the top level, and undoes a move into a different folder', () => {
    expect(renameAction(notes, [], 'Trip', 'Holiday', true)).toEqual({ kind: 'rename-mount', mountId: 2 });
    expect(renameAction(notes, [], 'Trip', 'Archive/Trip', true)).toEqual({ kind: 'undo', notice: 'share.topLevel' });
  });

  it('does not change the files of a shared folder when they move with it, for each sequence of events', () => {
    expect(renameAction(notes, [], 'Trip/Days.md', 'Holiday/Days.md', false)).toEqual({ kind: 'none' });
    expect(
      renameAction(vault(root, { ...trip, name: 'Holiday' }), [], 'Trip/Days.md', 'Holiday/Days.md', false),
    ).toEqual({ kind: 'none' });
  });

  it('undoes the move of a folder that contains a shared folder, while the share is active', () => {
    const open = [owned({ id: 9, path: 'Projects/Garden/', repo_id: 7 })];
    expect(renameAction(notes, open, 'Projects', 'Work', true)).toEqual({ kind: 'undo', notice: 'share.unshareFirst' });
    const stopped = [owned({ id: 9, path: 'Projects/Garden/', repo_id: 7, state: 'revoked' })];
    expect(renameAction(notes, stopped, 'Projects', 'Work', true)).toEqual({ kind: 'none' });
  });

  it('keeps the rename of a file for the next sync', () => {
    expect(renameAction(notes, [], 'Projects/a.md', 'Projects/b.md', false)).toEqual({ kind: 'record' });
    expect(renameAction(null, [], 'a.md', 'b.md', false)).toEqual({ kind: 'record' });
  });
});

describe('the share status of a folder', () => {
  const shares = [
    owned({ id: 9, path: 'Projects/Garden/', recipient: 'bob' }),
    owned({ id: 10, path: 'Projects/Garden/', recipient: 'carol', state: 'broken' }),
    owned({ id: 11, path: 'Old/', state: 'revoked' }),
    owned({ id: 12, path: 'Diary/', repo_id: 8 }),
  ];

  it('lists all the users who have a folder of this vault, and ignores ended shares and other repos', () => {
    expect(folderSharing(notes, shares, 'Projects/Garden')).toEqual({ kind: 'byYou', shares: shares.slice(0, 2) });
    for (const path of ['Projects', 'Projects/Garden/Beds', 'Old', 'Diary'])
      expect(folderSharing(notes, shares, path), path).toEqual({ kind: 'none' });
    expect(folderSharing(null, shares, 'Projects/Garden')).toEqual({ kind: 'none' });
    expect(folderSharing(vault(trip), shares, 'Projects/Garden')).toEqual({ kind: 'none' });
  });

  it('separates a folder that is shared with the user from a folder inside it', () => {
    expect(folderSharing(notes, shares, 'Books')).toEqual({ kind: 'withYou', mount: books });
    expect(folderSharing(notes, shares, 'Trip/Days')).toEqual({ kind: 'inside' });
  });

  it('lists the folders with a mark, and lists a folder with more than one recipient only one time', () => {
    expect(sharedFolders(notes, shares)).toEqual({ byYou: ['Projects/Garden'], withYou: ['Trip', 'Books'] });
    expect(sharedFolders(null, shares)).toEqual({ byYou: [], withYou: [] });
  });
});

describe('incomingShares', () => {
  it('tells which folders this vault has, and never uses the offer of a peer as a share with the same id', () => {
    const offer = { shared_by: 'alice', folder_name: 'Trip', mode: 'rw' as const, state: 'active' as const };
    const me = {
      shares_offered: [
        { id: 4, ...offer },
        { id: 5, ...offer, folder_name: 'Garden', state: 'offered' as const },
      ],
      remote_offers: [{ id: 4, ...offer, folder_name: 'Books' }] as unknown as MeResponse['remote_offers'],
    };
    const here = vault(root, { ...trip, name: 'Holiday', share_id: 4 });
    expect(incomingShares(me, here).map((s) => [s.folder_name, s.remote, s.folder])).toEqual([
      ['Trip', false, 'Holiday'],
      ['Garden', false, null],
      ['Books', true, null],
    ]);
    expect(incomingShares(null, here)).toEqual([]);
  });
});

describe('suggestRecipients', () => {
  const people = [
    { address: 'bob', author_name: 'Robert Miller' },
    { address: 'rosa', author_name: 'Rosa' },
    { address: 'jenny@robs-server', author_name: 'Jenny' },
  ];
  const suggested = (query: string, taken?: string[]) => suggestRecipients(people, query, taken).map((p) => p.address);

  it('finds people by username, name or service, with those that start with the text first', () => {
    expect(suggested('ROB')).toEqual(['bob', 'jenny@robs-server']);
    expect(suggested('mill')).toEqual(['bob']);
    expect(suggested('nobody')).toEqual([]);
  });

  it('suggests all the people before the user types, but not those who have the folder', () => {
    expect(suggested('')).toEqual(['bob', 'rosa', 'jenny@robs-server']);
    expect(suggested('', ['bob'])).toEqual(['rosa', 'jenny@robs-server']);
  });
});

describe('folderMarkRule', () => {
  it('matches each folder by its path, for all characters in its name', () => {
    const css = folderMarkRule(['Projects/Trip', 'a "b" \\ c'], '<svg/>');
    expect(css).toContain('.nav-folder-title[data-path="Projects/Trip"]::after,');
    expect(css).toContain('.nav-folder-title[data-path="a \\"b\\" \\\\ c"]::after {');
    expect(css).toContain('data:image/svg+xml,%3Csvg%2F%3E');
    expect(folderMarkRule([], '<svg/>')).toBe('');
  });
});
