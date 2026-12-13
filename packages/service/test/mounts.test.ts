import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isMarkdown, PathError } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../src/config.ts';
import { Db, now } from '../src/db.ts';
import { Mounts, mountName, type ResolvedMount } from '../src/domain/mounts.ts';
import { HttpError } from '../src/errors.ts';
import { git } from '../src/git/exec.ts';
import { RepoManager } from '../src/repos.ts';
import type { RepoRow } from '../src/store/rows.ts';

// The access rules alone (design doc: Access rules and security, steps 1 to 5):
// which mount gives access to which part of a repo, for which user, and its
// contents. The test writes the rows directly into the tables. The repos are
// bare repos in a temporary folder.

let root: string;
let db: Db;
let repos: RepoManager;
let mounts: Mounts;

const author = { GIT_AUTHOR_NAME: 'O', GIT_AUTHOR_EMAIL: 'o@x', GIT_COMMITTER_NAME: 'O', GIT_COMMITTER_EMAIL: 'o@x' };

/** Marcel owns a repo. Anna gets its folder Projects/Trip, and also has a folder from a user of a peer. */
const ids = {
  marcel: 0,
  anna: 0,
  repo: 0,
  marcelVault: 0,
  annaVault: 0,
  root: 0,
  trip: 0,
  share: 0,
  remote: 0,
};

/** A bare remote with these files on its branch, pushed from a temporary clone. */
async function remoteWith(name: string, files: Record<string, string>): Promise<string> {
  const remote = join(root, `${name}.git`);
  await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  const work = await mkdtemp(join(root, 'work-'));
  await git(['init', '--quiet', '--initial-branch=main', work]);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(work, path)), { recursive: true });
    await writeFile(join(work, path), text);
  }
  await git(['add', '-A'], { cwd: work });
  await git(['commit', '--quiet', '-m', 'files'], { cwd: work, env: author });
  await git(['push', '--quiet', remote, 'main'], { cwd: work });
  return remote;
}

/** A change on the branch of the remote from a different Git client. */
async function pushToRemote(remote: string, change: (work: string) => Promise<void>): Promise<void> {
  const work = await mkdtemp(join(root, 'push-'));
  await git(['clone', '--quiet', remote, work]);
  await change(work);
  await git(['add', '-A'], { cwd: work });
  await git(['commit', '--quiet', '-m', 'change'], { cwd: work, env: author });
  await git(['push', '--quiet', 'origin', 'main'], { cwd: work });
}

const insert = (sql: string, ...params: (string | number | null)[]) => db.run(sql, ...params).id;
const user = (name: string) =>
  insert(
    "INSERT INTO users (username, password_hash, author_name, author_email, created_at) VALUES (?, '', ?, ?, ?)",
    name,
    name,
    `${name}@x`,
    now(),
  );

/** The HTTP status and the code of the answer from an access rule. */
function refusal(fn: () => unknown): { status: number; code: string } | null {
  try {
    fn();
    return null;
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, code: e.code };
    throw e;
  }
}

async function refusalOf(promise: Promise<unknown>): Promise<{ status: number; code: string } | null> {
  try {
    await promise;
    return null;
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, code: e.code };
    throw e;
  }
}

const shareState = () => db.get<{ state: string }>('SELECT state FROM shares WHERE id = ?', ids.share)!.state;
let remote: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-mounts-'));
  const config: Config = {
    port: 0,
    dataDir: root,
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'clones'),
    masterKey: Buffer.alloc(32, 3),
    publicHost: 'colab.example',
    adminPassword: null,
    allowLocalRemotes: true,
    fetchIntervalMs: 0,
    workBackupMs: 0,
    autosaveHour: null,
    backupDir: join(root, 'backup'),
    backupIntervalMs: 0,
    maxFileBytes: 25 * 1024 * 1024,
  };
  db = new Db(config.dbFile);
  repos = new RepoManager(db, config);
  mounts = new Mounts(db, repos);

  remote = await remoteWith('marcel', {
    'Projects/Trip/Packing.md': '# Packing\n',
    'Projects/Trip/map.png': 'png',
    'Private/Diary.md': '# Diary\n',
    // A top-level folder with the same name as a share mount of Marcel. The root mount does not include it.
    'From Anna/Old.md': '# Old\n',
  });
  ids.marcel = user('marcel');
  ids.anna = user('anna');
  ids.repo = insert(
    "INSERT INTO repos (url, branch, auth_kind, created_at) VALUES (?, 'main', 'none', ?)",
    remote,
    now(),
  );
  db.run('INSERT INTO repo_owners (repo_id, user_id) VALUES (?, ?)', ids.repo, ids.marcel);
  await repos.verify(repos.row(ids.repo)!);

  ids.marcelVault = insert('INSERT INTO vaults (user_id, name) VALUES (?, ?)', ids.marcel, 'Personal');
  ids.annaVault = insert('INSERT INTO vaults (user_id, name) VALUES (?, ?)', ids.anna, 'Travel');
  ids.root = insert("INSERT INTO mounts (vault_id, kind, repo_id) VALUES (?, 'root', ?)", ids.marcelVault, ids.repo);
  ids.share = insert(
    "INSERT INTO shares (repo_id, path, created_by, recipient_id, mode, state, created_at) VALUES (?, 'Projects/Trip/', ?, ?, 'ro', 'active', ?)",
    ids.repo,
    ids.marcel,
    ids.anna,
    now(),
  );
  ids.trip = insert(
    "INSERT INTO mounts (vault_id, kind, share_id, name) VALUES (?, 'share', ?, 'Trip')",
    ids.annaVault,
    ids.share,
  );

  // The vault of Marcel has a folder that is shared with him. Thus his root mount does not include that name.
  const peer = insert(
    "INSERT INTO peers (name, url, public_key, created_at) VALUES ('annas-server', 'https://a.example', 'k', ?)",
    now(),
  );
  const offer = insert(
    "INSERT INTO remote_offers (peer_id, remote_share_id, recipient_id, shared_by, folder_name, mode, state, created_at) VALUES (?, 1, ?, 'anna@annas-server', 'Notes', 'rw', 'active', ?)",
    peer,
    ids.marcel,
    now(),
  );
  ids.remote = insert(
    "INSERT INTO mounts (vault_id, kind, offer_id, remote_mount_id, name) VALUES (?, 'remote', ?, 7, 'From Anna')",
    ids.marcelVault,
    offer,
  );
});

afterAll(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

describe('find a mount (Access rules, steps 1 to 3)', () => {
  it('gives the owner the full repo, without the folders that are separate mounts', () => {
    const r = mounts.resolve(ids.root, ids.marcel);
    expect(r).toMatchObject({ prefix: '', mode: 'rw', share: null });
    expect(r.repo.id).toBe(ids.repo);
    expect([...r.excluded]).toEqual(['from anna']);
  });

  it('gives the recipient only the shared folder, in the mode of the share', () => {
    const r = mounts.resolve(ids.trip, ids.anna);
    expect(r).toMatchObject({ prefix: 'Projects/Trip/', mode: 'ro' });
    expect(r.share?.id).toBe(ids.share);
  });

  it('answers 404 for the mount of a different user, thus a user cannot find it', () => {
    expect(refusal(() => mounts.resolve(ids.root, ids.anna))).toEqual({ status: 404, code: 'not_found' });
    expect(refusal(() => mounts.resolve(ids.trip, ids.marcel))).toEqual({ status: 404, code: 'not_found' });
    expect(refusal(() => mounts.resolve(999_999, ids.marcel))).toEqual({ status: 404, code: 'not_found' });
  });

  it('gives no data from a folder of a peer, because it is at the peer', () => {
    expect(refusal(() => mounts.resolve(ids.remote, ids.marcel))).toEqual({ status: 404, code: 'not_found' });
  });

  it('makes sure that the user of the vault still owns the repo of the root mount', () => {
    db.run('DELETE FROM repo_owners WHERE repo_id = ? AND user_id = ?', ids.repo, ids.marcel);
    try {
      expect(refusal(() => mounts.resolve(ids.root, ids.marcel))).toEqual({ status: 404, code: 'not_found' });
    } finally {
      db.run('INSERT INTO repo_owners (repo_id, user_id) VALUES (?, ?)', ids.repo, ids.marcel);
    }
  });

  it('answers 410 for an ended share, and still finds a broken share', () => {
    for (const [state, expected] of [
      ['revoked', { status: 410, code: 'mount_gone' }],
      ['offered', { status: 410, code: 'mount_gone' }],
      ['broken', null],
    ] as const) {
      db.run('UPDATE shares SET state = ? WHERE id = ?', state, ids.share);
      expect(
        refusal(() => mounts.resolve(ids.trip, ids.anna)),
        state,
      ).toEqual(expected);
    }
    db.run("UPDATE shares SET state = 'active' WHERE id = ?", ids.share);
  });
});

describe('write through a mount', () => {
  it('must have a read-write mount and an active share', () => {
    const owner = mounts.resolve(ids.root, ids.marcel);
    const recipient = mounts.resolve(ids.trip, ids.anna);
    expect(refusal(() => mounts.requireWritable(owner))).toBeNull();
    expect(refusal(() => mounts.requireWritable(recipient))).toEqual({ status: 403, code: 'forbidden' });
    const broken: ResolvedMount = { ...recipient, share: { ...recipient.share!, state: 'broken' } };
    expect(refusal(() => mounts.requireActiveShare(broken))).toEqual({ status: 409, code: 'share_broken' });
    expect(refusal(() => mounts.requireActiveShare(owner))).toBeNull();
  });

  it('changes mount paths to repo paths, and rejects the folder of a share mount in a root mount (step 4)', () => {
    const owner = mounts.resolve(ids.root, ids.marcel);
    const recipient = mounts.resolve(ids.trip, ids.anna);
    expect(mounts.toRepo(recipient, 'Packing.md')).toBe('Projects/Trip/Packing.md');
    expect(mounts.toRepo(owner, 'Private/Diary.md')).toBe('Private/Diary.md');
    expect(refusal(() => mounts.toRepo(owner, 'from anna/New.md'))).toEqual({ status: 400, code: 'bad_request' });
    expect(() => mounts.toRepo(recipient, '../Private/Diary.md')).toThrow(PathError);
    expect(() => mounts.toRepo(recipient, '.git/config')).toThrow(PathError);
  });

  it('selects the repo paths in the mount, and only the given paths if there are any', () => {
    const recipient = mounts.resolve(ids.trip, ids.anna);
    const all = mounts.inMount(recipient);
    expect(all('Projects/Trip/Packing.md')).toBe(true);
    expect(all('Private/Diary.md')).toBe(false);
    const some = mounts.inMount(recipient, ['map.png']);
    expect(some('Projects/Trip/map.png')).toBe(true);
    expect(some('Projects/Trip/Packing.md')).toBe(false);
    expect(mounts.inMount(mounts.resolve(ids.root, ids.marcel))('From Anna/Old.md')).toBe(false);
  });
});

describe('the contents of a mount', () => {
  it('lists the files of a share as mount paths, and the files of the owner without the folders of share mounts', async () => {
    const shared = await mounts.tree(mounts.resolve(ids.trip, ids.anna));
    expect(shared.files.map((f) => f.path).sort()).toEqual(['Packing.md', 'map.png']);
    const own = await mounts.tree(mounts.resolve(ids.root, ids.marcel));
    expect(own.files.map((f) => f.path).sort()).toEqual([
      'Private/Diary.md',
      'Projects/Trip/Packing.md',
      'Projects/Trip/map.png',
    ]);
  });

  it('lets a mount read only the blobs in it (step 5)', async () => {
    const recipient = mounts.resolve(ids.trip, ids.anna);
    const owner = mounts.resolve(ids.root, ids.marcel);
    const diary = (await mounts.tree(owner)).files.find((f) => f.path === 'Private/Diary.md')!.sha;
    const packing = (await mounts.tree(recipient)).files.find((f) => f.path === 'Packing.md')!.sha;
    const { shas } = await mounts.shas(recipient);
    expect(shas.has(packing)).toBe(true);
    expect(shas.has(diary)).toBe(false);
  });

  it('pauses a share without its folder, does not give an empty tree, and continues when the folder is back', async () => {
    await pushToRemote(remote, async (work) => {
      await git(['mv', 'Projects/Trip', 'Projects/Journey'], { cwd: work });
    });
    expect(await refusalOf(mounts.tree(mounts.resolve(ids.trip, ids.anna)))).toEqual({
      status: 409,
      code: 'share_broken',
    });
    expect(shareState()).toBe('broken');

    await pushToRemote(remote, async (work) => {
      await git(['mv', 'Projects/Journey', 'Projects/Trip'], { cwd: work });
    });
    await mounts.refreshShares(repos.row(ids.repo)!);
    expect(shareState()).toBe('active');
  });

  it('finds a live note only if it is Markdown, in the mount, and in an active share', () => {
    const owner = mounts.resolve(ids.root, ids.marcel);
    const recipient = mounts.resolve(ids.trip, ids.anna);
    expect(mounts.livePath(recipient, 'Packing.md')).toBe('Projects/Trip/Packing.md');
    expect(mounts.livePath(recipient, 'map.png')).toBeNull();
    expect(mounts.livePath(owner, 'From Anna/Old.md')).toBeNull();
    expect(mounts.livePath({ ...recipient, share: { ...recipient.share!, state: 'broken' } }, 'Packing.md')).toBeNull();
    expect([isMarkdown('a.MD'), isMarkdown('a.canvas')]).toEqual([true, false]);
  });
});

describe('the name of a share mount', () => {
  it('is one folder that does not start with a dot', () => {
    expect(mountName('  Trip ')).toBe('Trip');
    for (const bad of ['Trip/Sub', '.obsidian', '.trash']) {
      expect(
        refusal(() => mountName(bad)),
        bad,
      ).toEqual({ status: 400, code: 'bad_request' });
    }
  });

  it('must not be the name of a different mount or of a top-level folder in the repo of the vault, in all letter cases', async () => {
    expect(await refusalOf(mounts.checkName(ids.marcelVault, 'FROM ANNA'))).toEqual({
      status: 409,
      code: 'name_clash',
    });
    expect(await refusalOf(mounts.checkName(ids.marcelVault, 'private'))).toEqual({
      status: 409,
      code: 'name_clash',
    });
    expect(await refusalOf(mounts.checkName(ids.marcelVault, 'Recipes'))).toBeNull();
    // During its rename, a mount can keep its own name.
    expect(await refusalOf(mounts.checkName(ids.annaVault, 'Trip', 'Trip'))).toBeNull();
  });

  it('does not let a repo become the root of a vault while a share mount has the name of one of its folders', async () => {
    const repo = repos.row(ids.repo) as RepoRow;
    const travel = insert('INSERT INTO vaults (user_id, name) VALUES (?, ?)', ids.marcel, 'Clash');
    insert("INSERT INTO mounts (vault_id, kind, share_id, name) VALUES (?, 'share', ?, 'private')", travel, ids.share);
    expect(await refusalOf(mounts.checkRoot(travel, repo))).toEqual({ status: 409, code: 'name_clash' });
    expect(await refusalOf(mounts.checkRoot(ids.annaVault, repo))).toBeNull();
  });
});
