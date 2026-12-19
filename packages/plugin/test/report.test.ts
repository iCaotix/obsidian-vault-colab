import { beforeEach, describe, expect, it } from 'vitest';
import { setLanguage } from '../src/i18n/index.ts';
import { brokenSharesText, deviceLimits, noPushText, pausedText, syncReport } from '../src/sync/report.ts';
import { mount, owned, repo, result } from './fixtures.ts';

beforeEach(() => setLanguage('en'));

const MIB = 1024 ** 2;
const limits = { maxFileBytes: 25 * MIB, serviceMaxFileBytes: 25 * MIB };

describe('syncReport', () => {
  it('adds all the mounts into one summary, only for Sync now', () => {
    const results = [result({ pulled: 2, pushed: 1, merged: 1 }), result({ pulled: 1, deletedLocally: 3 })];
    expect(syncReport(results, [], { ...limits, quiet: false })).toEqual([
      { text: 'Vault Colab: 3 pulled, 1 pushed, 1 merged, 3 deleted.' },
    ]);
    expect(syncReport(results, [], { ...limits, quiet: true })).toEqual([]);
  });

  it('lists the settings that a first sync got from the vault, also when it is quiet', () => {
    const results = [result({ replaced: ['.obsidian/app.json', '.obsidian/community-plugins.json'] })];
    expect(syncReport(results, [], { ...limits, quiet: true })).toEqual([
      {
        text: 'This device replaced its own settings with the settings of the vault:\n.obsidian/app.json\n.obsidian/community-plugins.json',
        duration: 15_000,
      },
    ]);
  });

  it('shows one notice for each type of message, and shows urgent notices longer', () => {
    const notes = syncReport(
      [
        result({ conflicts: ['a (conflict 2026-12-11 bob).md'], readOnlyChanges: 1 }),
        result({ caseCollisions: ['Notes/A.md'], refusedPaths: ['bad\\name.md'] }),
      ],
      ['Shared: unreachable'],
      { ...limits, quiet: true },
    );
    expect(notes.map((n) => n.duration)).toEqual([15_000, 20_000, 20_000, undefined, 15_000]);
    // A new conflict in the same note on the same day gets the same copy name. Its notice must show again.
    expect(notes.map((n) => n.always)).toEqual([true, undefined, undefined, undefined, undefined]);
    expect(notes[0]!.text).toBe(
      'Conflicts. Vault Colab kept the two versions:\na (conflict 2026-12-11 bob).md\nUse Show conflicts to resolve them.',
    );
    expect(notes[3]!.text).toBe('1 change in read-only folders is not uploaded.');
    expect(notes[4]!.text).toBe('Some folders did not sync:\nShared: unreachable');
  });

  it('tells which size limit skipped a file: that of this device, if it is lower, or that of the service', () => {
    const skipped = [result({ skipped: ['big.zip'] })];
    const device = syncReport(skipped, [], { maxFileBytes: 1.5 * MIB, serviceMaxFileBytes: 25 * MIB, quiet: true });
    expect(device).toEqual([
      {
        text: 'Not synced, because the files are larger than the limit of this device (1.5 MiB):\nbig.zip',
        duration: 15_000,
      },
    ]);
    const service = syncReport(skipped, [], { ...limits, quiet: true });
    expect(service[0]!.text).toBe(
      'Not synced, because the files are larger than the limit of the service (25 MiB):\nbig.zip',
    );
  });
});

describe('deviceLimits', () => {
  it('uses the file size limit of this device only if it is below that of the service', () => {
    const service = {
      max_file_bytes: 25 * MIB,
      max_commit_bytes: 50 * MIB,
      max_inline_bytes: MIB,
      max_piece_bytes: 4 * MIB,
      max_changes_per_commit: 500,
    };
    expect(deviceLimits(service, null).maxFileBytes).toBe(25 * MIB);
    expect(deviceLimits(service, 1).maxFileBytes).toBe(MIB);
    expect(deviceLimits(service, 100).maxFileBytes).toBe(25 * MIB);
    expect(deviceLimits(service, 1).maxCommitBytes).toBe(50 * MIB);
  });
});

describe('pausedText and noPushText', () => {
  const share = mount({ id: 2, kind: 'share', name: 'Trip', shared_by: 'alice' });
  const root = mount({ id: 1, kind: 'root', repo_id: 7 });

  it('tell a recipient the owner of the folder, and tell an owner the necessary steps', () => {
    expect(pausedText('Trip', share, 'share_broken')).toContain('alice');
    expect(pausedText('Trip', mount({ id: 2, kind: 'share' }), 'share_broken')).not.toContain('undefined');
    expect(pausedText('Notes', root, 'branch_missing')).not.toBe(pausedText('Notes', share, 'branch_missing'));
  });

  it('show the repo only to its owners, never to a recipient', () => {
    const repos = [repo({ id: 7, url: 'git@host:alice/notes.git' })];
    expect(noPushText('This vault', root, 3, repos)).toContain('git@host:alice/notes.git');
    expect(noPushText('This vault', root, 1, [])).toContain("this vault's repo");
    const toRecipient = noPushText('Trip', share, 2, repos);
    expect(toRecipient).toContain("alice's repo");
    expect(toRecipient).not.toContain('git@host');
    expect(toRecipient).toContain('2 local changes are not uploaded');
  });
});

describe('brokenSharesText', () => {
  it('lists the shares that have no folder, with their recipient, or returns nothing', () => {
    expect(brokenSharesText([owned({ id: 1, path: 'Trip/' })])).toBeNull();
    const text = brokenSharesText([
      owned({ id: 1, path: 'Trip/', state: 'broken' }),
      owned({ id: 2, path: 'Books/', recipient: 'carl', state: 'broken' }),
    ]);
    expect(text).toContain('Trip/ (with bob)\nBooks/ (with carl)');
  });
});
