import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api-error.ts';
import type { RepoAction } from '../src/obsidian/modals/manage-repo.ts';
import { RepoCommands } from '../src/obsidian/repo.ts';
import { repo } from './fixtures.ts';
import { shown, testCore } from './parts.ts';

const user = vi.hoisted(() => ({
  confirms: false,
  asked: [] as string[],
  addsKey: false,
  input: null as unknown,
  action: null as unknown,
}));
vi.mock('../src/obsidian/modals/confirm.ts', () => ({
  confirm: async (_app: unknown, text: string) => {
    user.asked.push(text);
    return user.confirms;
  },
}));
vi.mock('../src/obsidian/modals/code.ts', () => ({
  deployKeyDialog: () => ({ ask: async () => (user.addsKey ? true : null) }),
}));
vi.mock('../src/obsidian/modals/connect-repo.ts', () => ({
  ConnectRepoModal: class {
    ask = async () => user.input;
  },
}));
vi.mock('../src/obsidian/modals/manage-repo.ts', () => ({
  ManageRepoModal: class {
    ask = async () => user.action;
  },
}));

beforeEach(() => {
  shown.length = 0;
  Object.assign(user, { confirms: false, asked: [], addsKey: false, input: null, action: null });
});

/** `log` has the changes at the service in their sequence. `fails` gives the errors of an action. */
function setup(fails: Record<string, () => ApiError | null> = {}) {
  const log: unknown[][] = [];
  const call =
    (name: string, answer: unknown = null) =>
    async (...args: unknown[]) => {
      log.push([name, ...args]);
      const error = fails[name]?.();
      if (error) throw error;
      return answer;
    };
  const connected = repo({ id: 7, public_key: 'ssh-ed25519 AAA', size_bytes: 5 * 1024 ** 3, owners: ['alice', 'bob'] });
  const { core } = testCore({
    me: { repos: [connected] },
    api: {
      createRepo: call('create', {
        id: 8,
        public_key: (user.input as { authKind?: string })?.authKind === 'ssh' ? 'key' : null,
      }),
      ...Object.fromEntries(
        ['verifyRepo', 'setRoot', 'deleteRepo', 'addOwner', 'removeOwner'].map((n) => [n, call(n)]),
      ),
      updateRepo: call('update', connected),
    },
  });
  let syncs = 0;
  const commands = new RepoCommands(core, () => syncs++);
  const manage = (action: RepoAction) => {
    user.action = action;
    return commands.manageRepo();
  };
  return { core, commands, manage, log, syncs: () => syncs };
}

const mismatch = () => {
  let first = true;
  return () => {
    if (!first) return null;
    first = false;
    return new ApiError(409, { error: 'history_mismatch', message: 'the last commit is missing' });
  };
};

describe('a repo with a history that the service does not know', () => {
  it('is accepted only after the user agrees, because all the devices then get its files', async () => {
    const { commands, log } = setup({ verifyRepo: mismatch() });
    expect(await commands.verifyRepo(7)).toBe(false);
    expect(user.asked[0]).toContain('the last commit is missing');
    expect(log).toEqual([['verifyRepo', 7]]);

    user.confirms = true;
    const agreed = setup({ verifyRepo: mismatch() });
    expect(await agreed.commands.verifyRepo(7)).toBe(true);
    expect(agreed.log).toEqual([
      ['verifyRepo', 7],
      ['verifyRepo', 7, true],
    ]);
  });

  it('is not the reason of other errors, which come without a question', async () => {
    const { commands } = setup({ verifyRepo: () => new ApiError(502, { error: 'unreachable' }) });
    await expect(commands.verifyRepo(7)).rejects.toThrow('unreachable');
    expect(user.asked).toEqual([]);
  });

  it('is not connected to the vault if the user does not agree', async () => {
    user.input = { url: '/x.git', branch: 'main', authKind: 'none', username: '', token: '' };
    const { commands, log, syncs } = setup({ verifyRepo: mismatch() });
    await commands.connectRepo();
    expect(log.map(([name]) => name)).toEqual(['create', 'verifyRepo']);
    expect(syncs()).toBe(0);
  });
});

describe('Connect a repo', () => {
  it('verifies an SSH repo only after the user added the deploy key', async () => {
    user.input = { url: 'ssh://git@host/x.git', branch: 'main', authKind: 'ssh', username: 'u', token: 'secret' };
    const first = setup();
    await first.commands.connectRepo();
    // An SSH repo gets no username and no token.
    expect(first.log).toEqual([['create', { url: 'ssh://git@host/x.git', branch: 'main', auth_kind: 'ssh' }]]);
    expect(shown).toHaveLength(1);

    user.addsKey = true;
    const second = setup();
    await second.commands.connectRepo();
    expect(second.log.slice(1)).toEqual([
      ['verifyRepo', 8],
      ['setRoot', 5, 8],
    ]);
    expect(second.syncs()).toBe(1);
  });

  it('sends the username and the token of an HTTPS repo', async () => {
    user.input = { url: 'https://host/x.git', branch: 'main', authKind: 'https', username: 'u', token: 'secret' };
    const { commands, log } = setup();
    await commands.connectRepo();
    expect(log[0]).toEqual([
      'create',
      { url: 'https://host/x.git', branch: 'main', auth_kind: 'https', username: 'u', token: 'secret' },
    ]);
  });
});

describe('Manage the repo', () => {
  const dangerous: [RepoAction, unknown[]][] = [
    [{ kind: 'disconnect' }, ['deleteRepo', 7]],
    [{ kind: 'rotate-key' }, ['update', 7, { rotate_key: true }]],
    [{ kind: 'remove-owner', username: 'bob' }, ['removeOwner', 7, 'bob']],
    [{ kind: 'add-owner', username: 'eve' }, ['addOwner', 7, 'eve']],
  ];

  it('asks before an action that is difficult to undo or that gives full rights', async () => {
    for (const [action, call] of dangerous) {
      user.confirms = false;
      const refused = setup();
      await refused.manage(action);
      expect(refused.log, action.kind).toEqual([]);
      user.confirms = true;
      const agreed = setup();
      await agreed.manage(action);
      expect(agreed.log, action.kind).toEqual([call]);
    }
    expect(user.asked).toHaveLength(2 * dangerous.length);
  });

  it('verifies the repo again after a move and after a new token', async () => {
    user.addsKey = true;
    const move = setup();
    await move.manage({ kind: 'move', url: 'ssh://git@new/x.git', branch: 'main' });
    expect(move.log).toEqual([
      ['update', 7, { url: 'ssh://git@new/x.git', branch: 'main' }],
      ['verifyRepo', 7],
    ]);
    const token = setup();
    await token.manage({ kind: 'token', username: 'u', token: 'new' });
    expect(token.log).toEqual([
      ['update', 7, { username: 'u', token: 'new' }],
      ['verifyRepo', 7],
    ]);
  });

  it('syncs after a change of the ignore list or of Git LFS', async () => {
    for (const [action, change] of [
      [{ kind: 'ignore', text: '*.tmp' }, { ignore: '*.tmp' }],
      [{ kind: 'lfs', types: null }, { lfs_types: null }],
    ] as [RepoAction, object][]) {
      const { manage, log, syncs } = setup();
      await manage(action);
      expect(log).toEqual([['update', 7, change]]);
      expect(syncs(), action.kind).toBe(1);
    }
  });

  it('counts the size warnings from the new step, thus the current size gives no warning', async () => {
    const { core, manage } = setup();
    await manage({ kind: 'size-step', gib: 2 });
    expect(core.settings.sizeWarned).toEqual({ 7: 2 });
  });

  it('tells how to continue when shares prevent the disconnection', async () => {
    user.confirms = true;
    const { manage } = setup({
      deleteRepo: () => new ApiError(409, { error: 'repo_shared', message: 'it is shared' }),
    });
    await manage({ kind: 'disconnect' });
    expect(shown.join()).toMatch(/it is shared.*Stop the shares/s);
  });
});
