import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TreeResponse } from '@vault-collab/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Db } from '../src/db.ts';
import { git } from '../src/git/exec.ts';
import { adoptOldDatabase } from '../src/old-name.ts';
import { liveDocumentId } from '../src/security.ts';
import { b64, useService } from './service.ts';

describe('a database with the old name', () => {
  let root: string;
  const at = (name: string) => join(root, name);
  const adopt = () => adoptOldDatabase({ dbFile: at('vault-collab.sqlite'), backupDir: at('backup') });
  const names = (file: string) => {
    const db = new Db(file);
    try {
      return db.all<{ username: string }>('SELECT username FROM users').map((u) => u.username);
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'vault-collab-old-name-'));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('gets the new name together with its WAL, which can contain the last writes', async () => {
    const db = new Db(at('live.sqlite'));
    db.run(
      "INSERT INTO users (username, password_hash, author_name, author_email, created_at) VALUES ('a', 'h', 'A', 'a@x', 'now')",
    );
    // A copy while the database is open: the same files as after a crash.
    for (const suffix of ['', '-wal', '-shm']) await cp(at(`live.sqlite${suffix}`), at(`vault-colab.sqlite${suffix}`));
    db.close();
    await mkdir(at('backup'));
    await writeFile(at('backup/vault-colab.sqlite'), 'snapshot');

    adopt();
    expect(existsSync(at('vault-colab.sqlite'))).toBe(false);
    expect(existsSync(at('vault-colab.sqlite-wal'))).toBe(false);
    expect(existsSync(at('backup/vault-colab.sqlite'))).toBe(false);
    expect(existsSync(at('backup/vault-collab.sqlite'))).toBe(true);
    expect(names(at('vault-collab.sqlite'))).toEqual(['a']);
  });

  it('never replaces a database with the new name', async () => {
    await writeFile(at('vault-collab.sqlite'), 'new');
    await writeFile(at('vault-colab.sqlite'), 'old');
    adopt();
    expect(existsSync(at('vault-colab.sqlite'))).toBe(true);
  });
});

describe('a working copy at the old refs', () => {
  const s = useService({ people: ['marcel'] });
  const refs = async (cwd: string) =>
    (
      await git(
        ['for-each-ref', '--format=%(refname)', 'refs/vault-colab', 'refs/vault-colab-host', 'refs/vault-collab'],
        { cwd },
      )
    ).stdout
      .toString()
      .trim()
      .split('\n');

  /** A repo with an unsaved file, in the state that the service with the old name leaves. */
  async function oldRepo(name: string) {
    const { remote, repo, mount } = await s.vaultWithRepo('marcel', name);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Unsaved.md', content: b64('unsaved\n') }],
    });
    await s.parts.repos.backups.run(repo.id);
    const clone = join(s.root, 'clones', `${repo.id}.git`);
    const rename = async (cwd: string, from: string, to: string) => {
      const commit = (await git(['rev-parse', from], { cwd })).stdout.toString().trim();
      await git(['update-ref', to, commit], { cwd });
      await git(['update-ref', '-d', from], { cwd });
    };
    await rename(remote, 'refs/vault-collab/work', 'refs/vault-colab/work');
    await rename(clone, 'refs/vault-collab/work', 'refs/vault-colab/work');
    await rename(clone, 'refs/vault-collab-host/work', 'refs/vault-colab-host/work');
    const unsaved = async () => (await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`)).unsaved;
    return { remote, clone, repoId: repo.id, unsaved };
  }

  it('keeps its unsaved changes, and the next backup renames the ref on the host', async () => {
    const { remote, clone, repoId, unsaved } = await oldRepo('Renamed');
    await s.parts.repos.recoverClones();
    expect(await unsaved()).toEqual(['Unsaved.md']);
    await s.parts.repos.backups.run(repoId);
    expect(await refs(remote)).toEqual(['refs/vault-collab/work']);
    expect(await refs(clone)).toEqual(['refs/vault-collab/work']);
    expect(await unsaved()).toEqual(['Unsaved.md']);
  });

  it('comes back from the host if the clone is lost', async () => {
    const { remote, clone, repoId, unsaved } = await oldRepo('Lost');
    await rm(clone, { recursive: true, force: true });
    expect(await unsaved()).toEqual(['Unsaved.md']);
    await s.parts.repos.backups.run(repoId);
    expect(await refs(remote)).toEqual(['refs/vault-collab/work']);
  });
});

describe('the id of a live document', () => {
  it('does not change, because the database has one id for each path', () => {
    expect(liveDocumentId(Buffer.alloc(32, 1), 7, 'Notes/a.md')).toBe('Y_Uzbzfi903ixwUVA_kmCo6fWckV0ekrPprkNUCEKxk');
  });
});
