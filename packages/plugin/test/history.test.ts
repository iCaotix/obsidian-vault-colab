import type { DeletedFile, FileVersionInfo, SavedCommit } from '@vault-collab/shared';
import { TFile } from 'obsidian';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { History } from '../src/obsidian/history.ts';
import type { Syncing } from '../src/obsidian/syncing.ts';
import type { Preview } from '../src/review.ts';
import { shown, testCore } from './parts.ts';

const user = vi.hoisted(() => ({
  confirms: false,
  asked: [] as string[],
  /** The answer of the dialog, and what the dialog got. */
  answer: null as unknown,
  show: null as unknown,
}));
vi.mock('../src/obsidian/modals/confirm.ts', () => ({
  confirm: async (_app: unknown, text: string) => {
    user.asked.push(text);
    return user.confirms;
  },
}));
vi.mock('../src/obsidian/modals/history.ts', () => {
  class Dialog {
    constructor(...args: unknown[]) {
      user.show = args.at(-1);
    }
    ask = async () => user.answer;
  }
  return { FileHistoryModal: Dialog, DeletedFilesModal: Dialog, UndoSaveModal: Dialog };
});

beforeEach(() => {
  shown.length = 0;
  Object.assign(user, { confirms: false, asked: [], answer: null, show: null });
});

const version = (commit: string, text: string, path = 'Plan.md') =>
  ({ commit, path, sha: `sha-${text}`, size: text.length }) as FileVersionInfo;

/** `log` has the syncs and the changes at the service in their sequence. */
function setup(o: { current?: string; synced?: boolean; kept?: string[]; fails?: boolean } = {}) {
  const log: unknown[][] = [];
  const bytes = (text: string) => new TextEncoder().encode(text);
  const change = (kind: string) => async (id: number, request: unknown) => {
    log.push([kind, id, request]);
    if (o.fails) throw new Error('rejected');
    return { head: 'h', changed: 1, kept: o.kept ?? [] };
  };
  const { core } = testCore({
    api: {
      fileHistory: async () => ({
        current: { sha: `sha-${o.current ?? 'two'}`, size: 3 },
        versions: [version('c2', 'two'), version('c1', 'one', 'Old name.md')],
        more: false,
      }),
      deletedFiles: async () => ({ files: [], more: false }),
      savedCommits: async () => ({ commits: [] }),
      oldFile: async (_id: number, commit: string, path: string) => bytes(`${commit} ${path}\n`),
      blob: async (_id: number, sha: string) => bytes(`${sha}\n`),
      restore: change('restore'),
      undo: change('undo'),
    },
  });
  const syncing = {
    sync: async () => {
      log.push(['sync']);
      await core.refreshMe();
      return o.synced === false ? null : [];
    },
    refreshUnsaved: async () => {},
  } as unknown as Syncing;
  return { core, log, history: new History(core, syncing) };
}

describe('the file history', () => {
  it('restores a version from its earlier path, between two syncs', async () => {
    const { history, log } = setup();
    user.answer = version('c1', 'one', 'Old name.md');
    await history.fileHistory('Plan.md');
    expect(log).toEqual([
      ['sync'],
      ['restore', 1, [{ path: 'Plan.md', commit: 'c1', from_path: 'Old name.md' }]],
      ['sync'],
    ]);
    expect(user.asked).toEqual([]);
    expect(shown).toHaveLength(1);
  });

  it('shows the difference between a version and the file now', async () => {
    const { history } = setup();
    await history.fileHistory('Plan.md');
    const show = user.show as (v: FileVersionInfo) => Promise<Preview>;
    expect(await show(version('c1', 'one', 'Old name.md'))).toEqual({
      kind: 'text',
      lines: [
        { kind: '-', text: 'c1 Old name.md' },
        { kind: '+', text: 'sha-two' },
      ],
    });
  });

  it('asks before a restore deletes a version that is not in Git', async () => {
    const { history, log } = setup({ current: 'unsaved' });
    user.answer = version('c1', 'one');
    await history.fileHistory('Plan.md');
    expect(user.asked).toHaveLength(1);
    expect(log).toEqual([['sync']]);
    user.confirms = true;
    await history.fileHistory('Plan.md');
    expect(log.map(([kind]) => kind)).toEqual(['sync', 'sync', 'restore', 'sync']);
  });

  it('is only for files of the own repo that sync', async () => {
    const { core, history } = setup();
    const file = (path: string) => Object.assign(Object.create(TFile.prototype), { path }) as TFile;
    const items = (path: string) => {
      let n = 0;
      history.fileMenu({ addItem: () => n++ } as never, file(path));
      return n;
    };
    expect(items('Plan.md')).toBe(0);
    await core.refreshMe();
    expect(items('Plan.md')).toBe(1);
    // A shared folder, and the workspace on the ignore list.
    expect([items('Trip/x.md'), items('.obsidian/workspace.json')]).toEqual([0, 0]);
  });
});

describe('deleted files and undo', () => {
  it('restores the selected files', async () => {
    const { history, log } = setup({ kept: ['b.md'] });
    user.answer = [{ path: 'a.md', commit: 'c1', reason: 'saved' } as DeletedFile];
    await history.deletedFiles();
    expect(log[1]).toEqual(['restore', 1, [{ path: 'a.md', commit: 'c1' }]]);
    // The notice tells which files did not change.
    expect(shown.join()).toContain('b.md');
  });

  it('asks before the undo of a save', async () => {
    const { history, log } = setup();
    user.answer = { commit: 'c2', message: 'An error', file_count: 3 } as SavedCommit;
    await history.undoSave();
    expect(user.asked[0]).toContain('An error');
    expect(log).toEqual([['sync']]);
    user.confirms = true;
    await history.undoSave();
    expect(log.slice(1)).toEqual([['sync'], ['undo', 1, 'c2'], ['sync']]);
  });

  it('changes nothing without a sync before it, and shows an error of the service', async () => {
    const offline = setup({ synced: false });
    await offline.history.deletedFiles();
    expect(offline.log).toEqual([['sync']]);
    expect(shown).toHaveLength(1);
    shown.length = 0;
    const { history } = setup({ fails: true });
    user.answer = [{ path: 'a.md', commit: 'c1' }];
    await history.deletedFiles();
    expect(shown.join()).toContain('rejected');
  });
});
