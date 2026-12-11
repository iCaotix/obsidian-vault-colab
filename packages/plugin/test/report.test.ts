import { beforeEach, describe, expect, it } from 'vitest';
import { setLanguage } from '../src/i18n/index.ts';
import {
  brokenSharesText,
  deviceLimits,
  isConflictCopy,
  noPushText,
  pausedText,
  syncReport,
} from '../src/sync/report.ts';
import { mount, owned, repo, result } from './fixtures.ts';

// What a sync tells the user (sync/report.ts): which notices, in which words,
// and for how long.

beforeEach(() => setLanguage('en'));

const MIB = 1024 ** 2;
const limits = { maxFileBytes: 25 * MIB, serviceMaxFileBytes: 25 * MIB };

describe('syncReport', () => {
  it('sums every mount into one summary, for Sync now only', () => {
    const results = [result({ pulled: 2, pushed: 1, merged: 1 }), result({ pulled: 1, deletedLocally: 3 })];
    expect(syncReport(results, [], { ...limits, quiet: false })).toEqual([
      { text: 'Vault Colab: 3 pulled, 1 pushed, 1 merged, 3 deleted.' },
    ]);
    expect(syncReport(results, [], { ...limits, quiet: true })).toEqual([]);
  });

  it('names the settings a first sync took from the vault, even when quiet', () => {
    const results = [result({ replaced: ['.obsidian/app.json', '.obsidian/community-plugins.json'] })];
    expect(syncReport(results, [], { ...limits, quiet: true })).toEqual([
      {
        text: "This device took the vault's settings in place of its own:\n.obsidian/app.json\n.obsidian/community-plugins.json",
        duration: 15_000,
      },
    ]);
  });

  it('gives each kind of news a notice of its own, the urgent ones longer', () => {
    const notes = syncReport(
      [
        result({ conflicts: ['a (conflict 2026-12-11 bob).md'], readOnlyChanges: 1 }),
        result({ caseCollisions: ['Notes/A.md'], refusedPaths: ['bad\\name.md'] }),
      ],
      ['Shared: unreachable'],
      { ...limits, quiet: true },
    );
    expect(notes.map((n) => n.duration)).toEqual([15_000, 20_000, 20_000, undefined, 15_000]);
    expect(notes[0]!.text).toBe('Conflicts, both versions kept:\na (conflict 2026-12-11 bob).md');
    expect(notes[3]!.text).toBe('1 change in read-only folders was not uploaded.');
    expect(notes[4]!.text).toBe('Some folders did not sync:\nShared: unreachable');
  });

  it("names whose size limit skipped a file: this device's, when it is lower, or the service's", () => {
    const skipped = [result({ skipped: ['big.zip'] })];
    const device = syncReport(skipped, [], { maxFileBytes: 1.5 * MIB, serviceMaxFileBytes: 25 * MIB, quiet: true });
    expect(device).toEqual([
      { text: "Skipped, larger than this device's limit of 1.5 MiB:\nbig.zip", duration: 15_000 },
    ]);
    const service = syncReport(skipped, [], { ...limits, quiet: true });
    expect(service[0]!.text).toBe("Skipped, larger than the service's limit of 25 MiB:\nbig.zip");
  });
});

describe('deviceLimits', () => {
  it("takes this device's file size limit only below the service's", () => {
    const service = {
      max_file_bytes: 25 * MIB,
      max_commit_bytes: 50 * MIB,
      max_inline_bytes: MIB,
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

  it('tell a recipient whose folder it is, and an owner what to do', () => {
    expect(pausedText('Trip', share, 'share_broken')).toContain('alice');
    expect(pausedText('Trip', mount({ id: 2, kind: 'share' }), 'share_broken')).not.toContain('undefined');
    expect(pausedText('Notes', root, 'branch_missing')).not.toBe(pausedText('Notes', share, 'branch_missing'));
  });

  it('name the repo only to its owners, never to a recipient', () => {
    const repos = [repo({ id: 7, url: 'git@host:alice/notes.git' })];
    expect(noPushText('This vault', root, 3, repos)).toContain('git@host:alice/notes.git');
    expect(noPushText('This vault', root, 1, [])).toContain("this vault's repo");
    const toRecipient = noPushText('Trip', share, 2, repos);
    expect(toRecipient).toContain("alice's repo");
    expect(toRecipient).not.toContain('git@host');
    expect(toRecipient).toContain('2 local changes were not uploaded');
  });
});

describe('brokenSharesText', () => {
  it('lists the shares whose folder is missing, with their recipient, or nothing', () => {
    expect(brokenSharesText([owned({ id: 1, path: 'Trip/' })])).toBeNull();
    const text = brokenSharesText([
      owned({ id: 1, path: 'Trip/', state: 'broken' }),
      owned({ id: 2, path: 'Books/', recipient: 'carl', state: 'broken' }),
    ]);
    expect(text).toContain('Trip/ (with bob)\nBooks/ (with carl)');
  });
});

describe('isConflictCopy', () => {
  it("knows a conflict copy by its name's suffix", () => {
    expect(isConflictCopy('Notes/Plan (conflict 2026-12-11 bob).md')).toBe(true);
    expect(isConflictCopy('Notes/Plan (draft).md')).toBe(false);
  });
});
