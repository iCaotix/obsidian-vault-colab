import type { UnsavedFile } from '@vault-collab/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Saving } from '../src/obsidian/saving.ts';
import type { Syncing } from '../src/obsidian/syncing.ts';
import type { UnsavedAction, UnsavedGroup } from '../src/review.ts';
import type { Settings } from '../src/settings.ts';
import { shown, testCore } from './parts.ts';

const user = vi.hoisted(() => ({
  message: null as { message: string } | null,
  confirms: false,
  asked: [] as string[],
  groups: [] as unknown[],
  action: null as unknown,
}));
vi.mock('../src/obsidian/modals/confirm.ts', () => ({
  confirm: async (_app: unknown, text: string) => {
    user.asked.push(text);
    return user.confirms;
  },
}));
vi.mock('../src/obsidian/modals/save-message.ts', () => ({
  SaveMessageModal: class {
    ask = async () => user.message;
  },
}));
vi.mock('../src/obsidian/modals/unsaved.ts', () => ({
  UnsavedModal: class {
    constructor(_app: unknown, groups: unknown[]) {
      user.groups = groups;
    }
    ask = async () => user.action;
  },
}));

beforeEach(() => {
  shown.length = 0;
  Object.assign(user, { message: null, confirms: false, asked: [], groups: [], action: null });
});

const file = (path: string, ...by: string[]) =>
  ({ path, change: 'changed', changed_by: by.map((username) => ({ username })) }) as unknown as UnsavedFile;

/** Alice has unsaved changes in her repo, in Trip, and in Books, which she can only read. */
const unsaved: Record<number, UnsavedFile[]> = {
  1: [file('a.md', 'alice'), file('b.md', 'bob')],
  2: [file('x.md', 'alice')],
  3: [file('book.md', 'bob')],
};

/** `log` has the syncs, saves and reverts in their sequence. */
function setup(
  o: { settings?: Partial<Settings>; synced?: boolean; fails?: number; counts?: Record<number, number> } = {},
) {
  const log: unknown[][] = [];
  const act = (kind: string) => async (id: number, request?: unknown) => {
    log.push(request === undefined ? [kind, id] : [kind, id, request]);
    if (o.fails === id) throw new Error('rejected');
    const { length } = (request as { paths?: string[] } | undefined)?.paths ?? unsaved[id]!;
    return kind === 'save' ? { saved: length } : { reverted: length };
  };
  const { core } = testCore({
    settings: o.settings,
    services: {
      heads: async () => [1, 2, 3].map((id) => ({ id, head: 'h', unsaved: o.counts?.[id] ?? unsaved[id]!.length })),
      unsaved: async (id: number) => {
        if (o.fails === id) throw new Error('no list');
        return { files: unsaved[id] };
      },
      save: act('save'),
      revert: act('revert'),
    },
  });
  const syncing = {
    sync: async () => {
      log.push(['sync']);
      await core.refreshMe();
      return o.synced === false ? null : [];
    },
    refreshUnsaved: async () => true,
  } as unknown as Syncing;
  return { saving: new Saving(core, syncing), log };
}

describe('Save', () => {
  it('syncs first, then saves the mounts that have changes and that the user can change', async () => {
    const { saving, log } = setup();
    await saving.saveNow();
    expect(log).toEqual([['sync'], ['save', 1], ['save', 2]]);
    expect(shown).toEqual(['Vault Collab: saved 3 files.']);
  });

  it('saves nothing after a sync with an error, because the changes of this device are not in it', async () => {
    const { saving, log } = setup({ synced: false });
    await saving.saveNow();
    expect(log).toEqual([['sync']]);
    expect(shown).toHaveLength(1);
  });

  it('saves the other mounts after an error, and tells which one was not saved', async () => {
    const { saving, log } = setup({ fails: 1 });
    await saving.saveNow();
    expect(log.slice(1)).toEqual([
      ['save', 1],
      ['save', 2],
    ]);
    expect(shown.join()).toMatch(/did not save all.*rejected/s);
  });

  it('tells that there is nothing to save', async () => {
    const { saving, log } = setup({ counts: { 1: 0, 2: 0, 3: 0 } });
    await saving.saveNow();
    expect(log).toEqual([['sync']]);
    expect(shown).toEqual(['Vault Collab: there are no changes to save.']);
  });

  it('asks for a message if the setting is on. If the user cancels it, nothing occurs', async () => {
    const { saving, log } = setup({ settings: { askSaveMessage: true } });
    await saving.saveNow();
    expect(log).toEqual([]);
    user.message = { message: 'Trip is ready' };
    await saving.saveNow();
    expect(log[1]).toEqual(['save', 1, { message: 'Trip is ready' }]);
    log.length = 0;
    user.message = { message: '' };
    await saving.saveNow();
    expect(log[1]).toEqual(['save', 1]);
  });
});

describe('Revert all', () => {
  it('asks first, with the files and the other users who changed them', async () => {
    const { saving, log } = setup();
    await saving.revertAll();
    expect(user.asked).toHaveLength(1);
    for (const text of ['a.md', 'b.md', 'Trip/x.md', 'bob']) expect(user.asked[0]).toContain(text);
    expect(user.asked[0]).not.toContain('book.md');
    expect(log).toEqual([['sync']]);
  });

  it('reverts only the listed files of the mounts that the user can change, and then syncs', async () => {
    user.confirms = true;
    const { saving, log } = setup();
    await saving.revertAll();
    expect(log).toEqual([
      ['sync'],
      ['revert', 1, { paths: ['a.md', 'b.md'] }],
      ['revert', 2, { paths: ['x.md'] }],
      ['sync'],
    ]);
    expect(shown).toEqual(['Vault Collab: reverted 3 files.']);
  });

  it('does not touch a mount without a list of its files', async () => {
    user.confirms = true;
    const { saving, log } = setup({ fails: 1 });
    await saving.revertAll();
    expect(log.filter(([kind]) => kind === 'revert')).toEqual([['revert', 2, { paths: ['x.md'] }]]);
    expect(shown.join()).toContain('no list');
  });
});

describe('Show unsaved changes', () => {
  it('lists the files of all the mounts, and changes nothing when the user closes the dialog', async () => {
    const { saving, log } = setup();
    await saving.showUnsaved();
    expect((user.groups as UnsavedGroup[]).map((g) => [g.folder, g.readOnly, g.files.length])).toEqual([
      ['', false, 2],
      ['Trip/', false, 1],
      ['Books/', true, 1],
    ]);
    expect(log).toEqual([['sync']]);
  });

  it('saves the selected files without a question, and asks before it reverts them', async () => {
    const { saving, log } = setup();
    const action = (kind: UnsavedAction['kind']): UnsavedAction => ({
      kind,
      paths: new Map([[1, ['b.md']]]),
      message: 'Fix',
    });
    user.action = action('save');
    await saving.showUnsaved();
    expect(user.asked).toEqual([]);
    expect(log.slice(1)).toEqual([['save', 1, { paths: ['b.md'], message: 'Fix' }]]);

    user.action = action('revert');
    await saving.showUnsaved();
    expect(user.asked).toHaveLength(1);
    expect(log.some(([kind]) => kind === 'revert')).toBe(false);
    user.confirms = true;
    await saving.showUnsaved();
    expect(log.slice(-2)).toEqual([['revert', 1, { paths: ['b.md'] }], ['sync']]);
  });
});
