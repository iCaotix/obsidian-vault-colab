import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api-error.ts';
import type { DeletionAnswers } from '../src/obsidian/deletions.ts';
import { Syncing, type SyncingParts } from '../src/obsidian/syncing.ts';
import type { Settings } from '../src/settings.ts';
import type { MountContext, MountResult, MountState } from '../src/sync/types.ts';
import { result } from './fixtures.ts';
import { shown, testCore, testState, testStatus } from './parts.ts';

// The steps around the sync of each mount. The tests of the engine are in sync.test.ts.

const reload = vi.hoisted(() => ({ asked: 0, answer: Promise.resolve(false) }));
vi.mock('../src/obsidian/modals/confirm.ts', () => ({
  confirm: () => {
    reload.asked++;
    return reload.answer;
  },
}));

beforeEach(() => {
  shown.length = 0;
  reload.asked = 0;
  reload.answer = Promise.resolve(false);
});

/** `sync` is the engine, for one mount. */
function setup(
  sync: (m: MountContext) => Partial<MountResult> | Promise<Partial<MountResult>> = () => ({}),
  o: Parameters<typeof testCore>[0] & {
    states?: Record<number, MountState>;
    answers?: DeletionAnswers[];
    written?: Promise<void>;
  } = {},
) {
  const { core, saved, commands } = testCore(o);
  const { lines, status } = testStatus();
  const { state, kept } = testState(o.states);
  const runs: MountContext[] = [];
  const held: string[][] = [];
  let moved = 0;
  const answers = [...(o.answers ?? [])];
  const syncing = new Syncing(core, {
    engine: {
      syncMount: async (m: MountContext) => {
        runs.push(m);
        return result(await sync(m));
      },
    },
    state,
    status,
    isLive: (path: string) => path === 'Live.md',
    written: () => o.written ?? Promise.resolve(),
    remoteMoved: () => moved++,
    deletions: {
      take: () => answers.shift() ?? { approved: new Set(), restore: new Set() },
      synced: async (results: MountResult[]) => void held.push(results.flatMap((r) => r.heldDeletions)),
    },
  } as unknown as SyncingParts);
  return { core, syncing, runs, saved, lines, kept, held, commands, moved: () => moved };
}

const offline = () => {
  throw new Error('no connection');
};

describe('a sync of the vault', () => {
  it('changes no files when the versions cannot operate together, and tells what to update', async () => {
    let outdated: 'client' | 'service' = 'client';
    const me = async () => {
      throw new ApiError(426, { error: 'protocol_version', outdated });
    };
    const { core, syncing, runs } = setup(undefined, { api: { me } });
    expect(await syncing.sync(false)).toBeNull();
    outdated = 'service';
    expect(await core.requireMe()).toBeNull();
    expect(runs).toEqual([]);
    expect(core.settings.token).toBe('t');
    expect(shown[0]).toMatch(/^The plugin on this device is too old/);
    expect(shown[1]).toMatch(/^The service is too old/);
  });

  it('syncs the repo first, then the shared folders, and returns the paths that it wrote', async () => {
    const { syncing, runs, lines, held } = setup((m) => ({
      changedLocally: [`${m.folder}a.md`],
      heldDeletions: [`${m.id}`],
    }));
    expect(await syncing.sync(true)).toEqual(['a.md', 'Books/a.md', 'Trip/a.md']);
    expect(runs.map((m) => m.folder)).toEqual(['', 'Books/', 'Trip/']);
    expect(held).toEqual([['1', '3', '2']]);
    expect(syncing.failed).toBe(false);
    expect(lines.at(-1)).toBeUndefined();
    expect(shown).toEqual([]);
  });

  it('waits until the files of the renamed notes contain the text of their editors', async () => {
    let write = () => {};
    const { syncing, runs } = setup(undefined, { written: new Promise((resolve) => (write = resolve)) });
    const sync = syncing.sync(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toEqual([]);
    write();
    await sync;
    expect(runs).toHaveLength(3);
  });

  it('never runs two times at once', async () => {
    let running = 0;
    let most = 0;
    const { syncing, runs } = setup(async () => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 2));
      running--;
      return {};
    });
    await Promise.all([syncing.sync(true), syncing.sync(false), syncing.sync(true)]);
    expect(runs).toHaveLength(9);
    expect(most).toBe(1);
  });

  it('syncs the other mounts after an error in one of them, and tells which one', async () => {
    const { syncing, runs } = setup((m) => (m.id === 3 ? offline() : { changedLocally: [`${m.folder}a.md`] }));
    expect(await syncing.sync(true)).toEqual(['a.md', 'Trip/a.md']);
    expect(runs).toHaveLength(3);
    expect(syncing.failed).toBe(true);
    expect(shown.join()).toMatch(/Books.*no connection/s);
  });

  it('changes nothing without an answer of the service, or when the vault does not exist', async () => {
    for (const [o, text] of [
      [{ api: { me: offline } }, 'Cannot reach'],
      [{ api: { me: () => Promise.reject(new ApiError(401, null)) } }, 'logged out'],
      [{ me: { vaults: [] } }, 'vault'],
    ] as const) {
      shown.length = 0;
      const { syncing, runs } = setup(undefined, o as never);
      expect(await syncing.sync(true), text).toBeNull();
      expect(runs, text).toEqual([]);
      expect(syncing.failed, text).toBe(true);
      expect(shown.join(), text).toContain(text);
    }
  });

  it('gives the answers about deletions to one sync only', async () => {
    const { syncing, runs } = setup(undefined, {
      answers: [{ approved: new Set(['old.md', 'Trip/old.md']), restore: new Set(['back.md']) }],
      settings: { maxDeletions: 3 },
    });
    await syncing.sync(true);
    await syncing.sync(true);
    const [root, , trip, later] = runs;
    expect(root!.deletions.limit).toBe(3);
    expect(['old.md', 'back.md'].map((p) => [root!.deletions.approved(p), root!.deletions.restore(p)])).toEqual([
      [true, false],
      [false, true],
    ]);
    expect(trip!.deletions.approved('old.md')).toBe(true);
    expect(later!.deletions.approved('old.md')).toBe(false);
    expect(later!.deletions.restore('back.md')).toBe(false);
  });

  it('removes the mount of a share that ended, and pauses a share without its folder', async () => {
    const deleted: number[] = [];
    const { syncing } = setup((m) => (m.id === 2 ? { gone: true } : m.id === 3 ? { paused: 'share_broken' } : {}), {
      api: { deleteMount: async (id: number) => void deleted.push(id) },
    });
    await syncing.sync(true);
    expect(deleted).toEqual([2]);
    expect(shown.some((t) => t.includes('Trip'))).toBe(true);
    expect(shown.some((t) => t.includes('Books') && t.includes('bob'))).toBe(true);
  });

  it('keeps the base contents of all the mounts, and deletes the others', async () => {
    const file = (sha: string) => ({ head: 'h', files: { 'a.md': { sha, size: 1, mtime: 1 } } });
    const { syncing, kept } = setup(undefined, { states: { 1: file('one'), 2: file('two') } });
    await syncing.sync(true);
    expect(kept).toEqual([['one', 'two']]);
  });
});

describe('the renames after a sync', () => {
  const pendingRenames: Settings['pendingRenames'] = [
    ['a.md', 'b.md'],
    ['Trip/a.md', 'Trip/b.md'],
  ];

  it('go away when their mount synced, and stay for a mount with an error or a pause', async () => {
    for (const trip of [offline, () => ({ paused: 'share_broken' as const })]) {
      const { syncing, core, runs } = setup((m) => (m.id === 2 ? trip() : {}), { settings: { pendingRenames } });
      await syncing.sync(true);
      expect(runs[0]!.renames).toEqual([['a.md', 'b.md']]);
      expect(runs[2]!.renames).toEqual([['a.md', 'b.md']]);
      expect(core.settings.pendingRenames).toEqual([['Trip/a.md', 'Trip/b.md']]);
    }
  });

  it('stay when the device could not read the renamed file', async () => {
    const { syncing, core } = setup((m) => (m.id === 1 ? { failed: ['b.md'] } : {}), { settings: { pendingRenames } });
    await syncing.sync(true);
    expect(core.settings.pendingRenames).toEqual([['a.md', 'b.md']]);
  });

  it('stay when they occurred during the sync', async () => {
    const { syncing, core, saved } = setup(
      (m) => {
        if (m.id === 1) core.settings.pendingRenames = [...core.settings.pendingRenames, ['late.md', 'new.md']];
        return {};
      },
      { settings: { pendingRenames } },
    );
    await syncing.sync(true);
    expect(core.settings.pendingRenames).toEqual([['late.md', 'new.md']]);
    expect(saved.at(-1)!.pendingRenames).toEqual([['late.md', 'new.md']]);
  });
});

describe('the bases of live notes after a sync', () => {
  it('go away only where the sync has a newer base', async () => {
    const during: (string | null)[] = [];
    const { syncing, core } = setup(
      (m) => {
        during.push(m.liveBase('a.md'));
        return m.id === 2 ? offline() : m.id === 1 ? { failed: ['bad.md'] } : {};
      },
      { settings: { liveBases: { 'a.md': 'root', 'bad.md': 'x', 'Trip/a.md': 'trip', 'Books/a.md': 'books' } } },
    );
    await syncing.sync(true);
    expect(during).toEqual(['root', 'books', 'trip']);
    expect(Object.keys(core.settings.liveBases).sort()).toEqual(['Trip/a.md', 'bad.md']);
  });
});

describe('the notices of a sync', () => {
  it('of automatic sync show one time, until Sync now shows them again', async () => {
    const { syncing } = setup((m) => (m.id === 1 ? { skipped: ['film.mp4'] } : {}));
    const count = () => shown.filter((t) => t.includes('film.mp4')).length;
    await syncing.sync(true);
    await syncing.sync(true);
    expect(count()).toBe(1);
    await syncing.sync(false);
    expect(count()).toBe(2);
    expect(shown.some((t) => t.startsWith('Vault Collab:'))).toBe(true);
    await syncing.sync(true);
    expect(count()).toBe(3);
  });

  it('about conflict copies always show', async () => {
    const { syncing } = setup((m) => (m.id === 1 ? { conflicts: ['copy.md'] } : {}));
    await syncing.sync(true);
    await syncing.sync(true);
    expect(shown.filter((t) => t.includes('copy.md'))).toHaveLength(2);
  });

  it('do not show a sync of a device that is not logged in', async () => {
    const { syncing, runs } = setup(undefined, { settings: { token: null } });
    await syncing.syncNow();
    expect(await syncing.sync(true)).toBeNull();
    expect(runs).toEqual([]);
    expect(shown).toHaveLength(1);
  });
});

describe('the offer to reload Obsidian', () => {
  const changed = (m: MountContext) => (m.id === 1 ? { changedLocally: ['.obsidian/app.json'] } : {});

  it('is there one time until the user answers, and does not stop the sync', async () => {
    let answer: (yes: boolean) => void = () => {};
    reload.answer = new Promise((r) => {
      answer = r;
    });
    const { syncing, commands } = setup(changed);
    await syncing.sync(true);
    await syncing.sync(true);
    expect(reload.asked).toBe(1);
    answer(true);
    await vi.waitFor(() => expect(commands).toEqual(['app:reload']));
    await syncing.sync(true);
    expect(reload.asked).toBe(2);
  });

  it('is not there for changes of notes', async () => {
    const { syncing } = setup((m) => ({ changedLocally: [`${m.folder}a.md`] }));
    await syncing.sync(true);
    expect(reload.asked).toBe(0);
  });
});

describe('a change from a different device', () => {
  const states = { 1: { head: 'one', files: {} }, 2: { head: 'two', files: {} } };
  const heads = (list: [number, string | null][]) => list.map(([id, head]) => ({ id, head, unsaved: 0 }));

  it('starts a sync if the head is not the one of the last sync', async () => {
    const { syncing, core, moved } = setup(undefined, { states });
    await core.refreshMe();
    await syncing.remoteChanged(heads([[1, 'one']]));
    // The event of a mount that this vault does not have.
    await syncing.remoteChanged(heads([[99, 'x']]));
    expect(moved()).toBe(0);
    await syncing.remoteChanged(
      heads([
        [1, 'one'],
        [2, 'newer'],
      ]),
    );
    expect(moved()).toBe(1);
  });

  it('is found by the check, also for a mount that never synced', async () => {
    for (const [list, expected] of [
      [[[1, 'one']], false],
      [[[1, 'newer']], true],
      [[[3, null]], true],
    ] as [[number, string | null][], boolean][]) {
      const { syncing } = setup(undefined, { states, services: { heads: async () => heads(list) } });
      expect(await syncing.moved(), JSON.stringify(list)).toBe(expected);
    }
  });
});
