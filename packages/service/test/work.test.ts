import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { conflictPath, type HeadsResponse, type TreeResponse, type UnsavedResponse } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapAdmin, createApp } from '../src/app.ts';
import type { Autosave } from '../src/autosave.ts';
import type { Config } from '../src/config.ts';
import { Db } from '../src/db.ts';
import { git } from '../src/git/exec.ts';
import type { RepoManager } from '../src/repos.ts';

// The working copy (design doc: Working copy and Save): following a branch
// that another Git client moved, its copy on the host, and what survives a
// lost or replaced clone.

let root: string;
let db: Db;
let app: ReturnType<typeof createApp>['app'];
let repos: RepoManager;
let autosave: Autosave;
const tokens: Record<string, string> = {};

const b64 = (s: string) => Buffer.from(s).toString('base64');
const author = { GIT_AUTHOR_NAME: 'O', GIT_AUTHOR_EMAIL: 'o@x', GIT_COMMITTER_NAME: 'O', GIT_COMMITTER_EMAIL: 'o@x' };

async function call<T>(who: string, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' },
    body: body === undefined ? null : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as T };
}

async function ok<T>(who: string, method: string, path: string, body?: unknown): Promise<T> {
  const r = await call<T>(who, method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}

async function blob(who: string, mount: number, path: string): Promise<string | null> {
  const file = (await ok<TreeResponse>(who, 'GET', `/mounts/${mount}/tree`)).files.find((f) => f.path === path);
  if (!file) return null;
  const res = await app.request(`/mounts/${mount}/blob/${file.sha}`, {
    headers: { authorization: `Bearer ${tokens[who]}` },
  });
  return res.text();
}

async function sha(who: string, mount: number, path: string): Promise<string> {
  return (await ok<TreeResponse>(who, 'GET', `/mounts/${mount}/tree`)).files.find((f) => f.path === path)!.sha;
}

/** A repo of Marcel's with a vault on it: its remote, repo id and root mount. */
async function vault(name: string) {
  const remote = join(root, `${name}.git`);
  await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  const repo = await ok<{ id: number }>('marcel', 'POST', '/repos', { url: remote, auth_kind: 'none' });
  await ok('marcel', 'POST', `/repos/${repo.id}/verify`);
  const v = await ok<{ id: number }>('marcel', 'POST', '/vaults', { name });
  const mount = (await ok<{ mounts: { id: number }[] }>('marcel', 'PUT', `/vaults/${v.id}/root`, { repo_id: repo.id }))
    .mounts[0]!.id;
  return { remote, repoId: repo.id, vaultId: v.id, mount };
}

/** Another Git client: clone, change, push. */
async function pushFromOutside(remote: string, files: Record<string, string | null>) {
  const clone = await mkdtemp(join(root, 'outside-'));
  await git(['clone', '--quiet', remote, clone]);
  for (const [path, text] of Object.entries(files)) {
    if (text === null) await git(['rm', '--quiet', path], { cwd: clone });
    else await writeFile(join(clone, path), text);
  }
  await git(['add', '-A'], { cwd: clone });
  await git(['commit', '--quiet', '-m', 'from outside'], { cwd: clone, env: author });
  await git(['push', '--quiet', 'origin', 'main'], { cwd: clone });
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-work-'));
  const config: Config = {
    port: 0,
    dataDir: root,
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'clones'),
    masterKey: Buffer.alloc(32, 5),
    publicHost: 'colab.example',
    adminPassword: 'admin-password-123',
    allowLocalRemotes: true,
    fetchIntervalMs: 0,
    workBackupMs: 0,
    autosaveHour: null,
    backupDir: join(root, 'backup'),
    backupIntervalMs: 0,
    maxFileBytes: 25 * 1024 * 1024,
  };
  db = new Db(config.dbFile);
  await bootstrapAdmin(db, config);
  ({ app, repos, autosave } = createApp(db, config));
  const login = async (username: string, password: string) => {
    const res = await app.request('/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password, device_name: 'test' }),
    });
    tokens[username] = ((await res.json()) as { token: string }).token;
  };
  await login('admin', 'admin-password-123');
  for (const name of ['marcel', 'anna']) {
    const { token } = await ok<{ token: string }>('admin', 'POST', '/invites');
    await app.request('/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invite: token, username: name, password: `${name}-password`, author_name: name }),
    });
    await login(name, `${name}-password`);
  }
});

afterAll(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

describe('the working copy, when another Git client moves the branch', () => {
  it('keeps unsaved files, merges text both changed on other lines, and keeps both versions where they overlap', async () => {
    const { remote, mount } = await vault('Moved');
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        { op: 'create', path: 'Merge.md', content: b64('one\ntwo\nthree\n') },
        { op: 'create', path: 'Clash.md', content: b64('same\n') },
        { op: 'create', path: 'Gone.md', content: b64('gone\n') },
        { op: 'create', path: 'Edited.md', content: b64('edited\n') },
      ],
    });
    await ok('marcel', 'POST', `/mounts/${mount}/save`);

    // Unsaved: an edit on line one, a clash, a delete, and an edit of a file the branch deletes.
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        {
          op: 'update',
          path: 'Merge.md',
          sha: await sha('marcel', mount, 'Merge.md'),
          content: b64('ONE\ntwo\nthree\n'),
        },
        { op: 'update', path: 'Clash.md', sha: await sha('marcel', mount, 'Clash.md'), content: b64('mine\n') },
        { op: 'delete', path: 'Gone.md', sha: await sha('marcel', mount, 'Gone.md') },
        {
          op: 'update',
          path: 'Edited.md',
          sha: await sha('marcel', mount, 'Edited.md'),
          content: b64('edited more\n'),
        },
        { op: 'create', path: 'New.md', content: b64('new\n') },
      ],
    });
    await pushFromOutside(remote, {
      'Merge.md': 'one\ntwo\nTHREE\n',
      'Clash.md': 'theirs\n',
      'Gone.md': 'gone, but edited outside\n',
      'Edited.md': null,
    });

    const tree = await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(await blob('marcel', mount, 'Merge.md')).toBe('ONE\ntwo\nTHREE\n');
    expect(await blob('marcel', mount, 'Clash.md')).toBe('theirs\n');
    const copy = conflictPath('Clash.md', 'marcel', new Date());
    expect(await blob('marcel', mount, copy)).toBe('mine\n');
    // An edit wins over a delete, both ways.
    expect(await blob('marcel', mount, 'Gone.md')).toBe('gone, but edited outside\n');
    expect(await blob('marcel', mount, 'Edited.md')).toBe('edited more\n');
    expect(tree.unsaved!.sort()).toEqual([copy, 'Edited.md', 'Merge.md', 'New.md'].sort());
  });
});

describe('a canvas, when another Git client moves the branch', () => {
  it('merges by card with the unsaved version, which stays unsaved', async () => {
    const line = (id: string) => `\t\t{"id":"${id}","type":"text","text":"${id}","x":0,"y":0,"width":250,"height":60}`;
    const canvas = (...ids: string[]) => `{\n\t"nodes":[\n${ids.map(line).join(',\n')}\n\t],\n\t"edges":[]\n}`;
    const { remote, mount } = await vault('Canvas');
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Board.canvas', content: b64(canvas('a')) }],
    });
    await ok('marcel', 'POST', `/mounts/${mount}/save`);
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        {
          op: 'update',
          path: 'Board.canvas',
          sha: await sha('marcel', mount, 'Board.canvas'),
          content: b64(canvas('a', 'mine')),
        },
      ],
    });
    await pushFromOutside(remote, { 'Board.canvas': canvas('a', 'theirs') });
    const tree = await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(tree.files.map((f) => f.path)).toEqual(['Board.canvas']);
    expect(tree.unsaved).toEqual(['Board.canvas']);
    expect(await blob('marcel', mount, 'Board.canvas')).toBe(canvas('a', 'theirs', 'mine'));
  });
});

describe('the copy on the host', () => {
  it('is pushed as refs/vault-colab/work, and brings unsaved changes back to a lost clone', async () => {
    const { remote, repoId, mount } = await vault('Backed up');
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Unsaved.md', content: b64('only on the service\n') }],
    });
    const { head } = await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    await repos.backups.run(repoId);
    expect((await git(['rev-parse', 'refs/vault-colab/work'], { cwd: remote })).stdout.toString().trim()).toBe(head);
    // The branch stays as it was: nothing saved.
    expect((await git(['for-each-ref', 'refs/heads'], { cwd: remote })).stdout.toString()).toBe('');

    await rm(join(root, 'clones', `${repoId}.git`), { recursive: true, force: true });
    expect(await blob('marcel', mount, 'Unsaved.md')).toBe('only on the service\n');
    expect((await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`)).unsaved).toEqual(['Unsaved.md']);
  });

  it('keeps unsaved changes when the repo is verified again, which clones it afresh', async () => {
    const { repoId, mount } = await vault('Verified again');
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Kept.md', content: b64('kept\n') }],
    });
    await ok('marcel', 'POST', `/repos/${repoId}/verify`);
    expect(await blob('marcel', mount, 'Kept.md')).toBe('kept\n');
  });

  it('keeps unsaved changes when the repo gets a new URL, on a host without the backup', async () => {
    const { remote, repoId, mount } = await vault('New URL');
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Saved.md', content: b64('saved\n') }],
    });
    await ok('marcel', 'POST', `/mounts/${mount}/save`);
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Unsaved.md', content: b64('not saved yet\n') }],
    });
    // The history moves to a new host, without refs/vault-colab/*.
    const mirror = join(root, 'New-URL-mirror.git');
    await git(['init', '--quiet', '--bare', '--initial-branch=main', mirror]);
    await git(['push', '--quiet', mirror, 'main'], { cwd: remote });
    expect((await git(['for-each-ref', 'refs/vault-colab'], { cwd: mirror })).stdout.toString()).toBe('');

    await ok('marcel', 'PATCH', `/repos/${repoId}`, { url: mirror });
    // Until verify, the clone still holds them: disconnecting is refused.
    expect((await call<{ error: string }>('marcel', 'DELETE', `/repos/${repoId}`)).json.error).toBe('unsaved_changes');
    await ok('marcel', 'POST', `/repos/${repoId}/verify`);
    expect(await blob('marcel', mount, 'Unsaved.md')).toBe('not saved yet\n');
    expect((await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`)).unsaved).toEqual(['Unsaved.md']);

    // A save goes to the new host.
    await ok('marcel', 'POST', `/mounts/${mount}/save`);
    expect((await git(['show', 'main:Unsaved.md'], { cwd: mirror })).stdout.toString()).toBe('not saved yet\n');
  });

  it('keeps unsaved changes when the repo gets a new branch', async () => {
    const { remote, repoId, mount } = await vault('Rebranched');
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Saved.md', content: b64('saved\n') }],
    });
    await ok('marcel', 'POST', `/mounts/${mount}/save`);
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Unsaved.md', content: b64('not saved yet\n') }],
    });
    await git(['branch', 'notes', 'main'], { cwd: remote });

    await ok('marcel', 'PATCH', `/repos/${repoId}`, { branch: 'notes' });
    await ok('marcel', 'POST', `/repos/${repoId}/verify`);
    expect(await blob('marcel', mount, 'Unsaved.md')).toBe('not saved yet\n');
    await ok('marcel', 'POST', `/mounts/${mount}/save`);
    expect((await git(['show', 'notes:Unsaved.md'], { cwd: remote })).stdout.toString()).toBe('not saved yet\n');
    expect((await git(['ls-tree', '--name-only', 'main'], { cwd: remote })).stdout.toString()).toBe('Saved.md\n');
  });
});

describe('saves', () => {
  it("are counted per mount in the vault's heads, refused for a read-only share, and automatic at night", async () => {
    const { repoId, vaultId, mount } = await vault('Heads');
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        { op: 'create', path: 'Shared/a.md', content: b64('a\n') },
        { op: 'create', path: 'Own.md', content: b64('own\n') },
      ],
    });
    const heads = await ok<HeadsResponse>('marcel', 'GET', `/vaults/${vaultId}/heads`);
    const { head } = await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(heads.mounts).toEqual([{ id: mount, head, unsaved: 2 }]);

    const share = await ok<{ id: number }>('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Shared',
      recipient: 'anna',
      mode: 'ro',
    });
    const annaVault = await ok<{ id: number }>('anna', 'POST', '/vaults', { name: 'Anna' });
    const annaMount = (
      await ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, { vault_id: annaVault.id, name: 'Shared' })
    ).id;
    // Anna sees the owner's unsaved file in the folder, and only that one.
    expect(
      (await ok<HeadsResponse>('anna', 'GET', `/vaults/${annaVault.id}/heads`)).mounts.map((m) => m.unsaved),
    ).toEqual([1]);
    expect((await call('anna', 'POST', `/mounts/${annaMount}/save`)).status).toBe(403);

    // The nightly save, as main.ts runs it.
    expect(await autosave.withUnsaved()).toContain(repoId);
    const saved = await repos.save(repos.row(repoId)!, () => true, null);
    expect(saved.saved).toBe(2);
    const remote = join(root, 'Heads.git');
    expect((await git(['log', '-1', '--format=%an|%s', 'main'], { cwd: remote })).stdout.toString().trim()).toBe(
      'marcel|Initial import',
    );
    expect(await autosave.withUnsaved()).not.toContain(repoId);
  });
});

describe('what the next save commits', () => {
  it('lists the unsaved files with who changed them, saves a choice of them, and reverts the rest', async () => {
    const { remote, repoId, mount } = await vault('Review');
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        { op: 'create', path: 'Trip/a.md', content: b64('a\n') },
        { op: 'create', path: 'Trip/b.md', content: b64('b\n') },
        { op: 'create', path: 'Own.md', content: b64('own\n') },
      ],
    });
    await ok('marcel', 'POST', `/mounts/${mount}/save`);
    const oldA = await sha('marcel', mount, 'Trip/a.md');

    // Anna, with the folder shared to her, edits in it, and so does Marcel.
    const share = await ok<{ id: number }>('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Trip',
      recipient: 'anna',
      mode: 'rw',
    });
    const annaVault = await ok<{ id: number }>('anna', 'POST', '/vaults', { name: 'Anna reviews' });
    const annaMount = (
      await ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, { vault_id: annaVault.id, name: 'Trip' })
    ).id;
    await ok('anna', 'POST', `/mounts/${annaMount}/changes`, {
      changes: [
        { op: 'update', path: 'a.md', sha: oldA, content: b64('a, longer from Anna\n') },
        { op: 'create', path: 'c.md', content: b64('c\n') },
      ],
    });
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        { op: 'update', path: 'Trip/a.md', sha: await sha('marcel', mount, 'Trip/a.md'), content: b64('a!\n') },
        { op: 'delete', path: 'Trip/b.md', sha: await sha('marcel', mount, 'Trip/b.md') },
        { op: 'update', path: 'Own.md', sha: await sha('marcel', mount, 'Own.md'), content: b64('own!\n') },
      ],
    });

    const list = await ok<UnsavedResponse>('marcel', 'GET', `/mounts/${mount}/unsaved`);
    expect(list.head).toBe((await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`)).head);
    expect(list.files.map((f) => [f.path, f.change, f.changed_by.map((p) => p.username)])).toEqual([
      ['Own.md', 'changed', ['marcel']],
      ['Trip/a.md', 'changed', ['anna', 'marcel']],
      ['Trip/b.md', 'deleted', ['marcel']],
      ['Trip/c.md', 'added', ['anna']],
    ]);
    const a = list.files.find((f) => f.path === 'Trip/a.md')!;
    expect(a.old_sha).toBe(oldA);
    expect(a.changed_by[0]).toMatchObject({ author_name: 'anna', bytes: 20 });
    expect(list.files.find((f) => f.path === 'Trip/c.md')!.old_sha).toBeNull();

    // Anna sees only her folder, paths in her mount, and may read the branch's version for a diff.
    const annas = await ok<UnsavedResponse>('anna', 'GET', `/mounts/${annaMount}/unsaved`);
    expect(annas.files.map((f) => f.path)).toEqual(['a.md', 'b.md', 'c.md']);
    const old = await app.request(`/mounts/${annaMount}/blob/${oldA}`, {
      headers: { authorization: `Bearer ${tokens.anna}` },
    });
    expect(await old.text()).toBe('a\n');
    // Not the branch's version of a file outside her folder.
    const ownOld = list.files.find((f) => f.path === 'Own.md')!.old_sha!;
    const outside = await app.request(`/mounts/${annaMount}/blob/${ownOld}`, {
      headers: { authorization: `Bearer ${tokens.anna}` },
    });
    expect(outside.status).toBe(404);

    // Anna saves one file of hers: only it goes to the branch, with her as author.
    const saved = await ok<{ saved: number; commit: string }>('anna', 'POST', `/mounts/${annaMount}/save`, {
      paths: ['c.md', 'Own.md'],
    });
    expect(saved.saved).toBe(1);
    expect((await git(['show', '--name-only', '--format=%an', saved.commit], { cwd: remote })).stdout.toString()).toBe(
      'anna\n\nTrip/c.md\n',
    );

    // Anna reverts Marcel's delete and their edit: back as on the branch, for everyone.
    const reverted = await ok<{ reverted: number }>('anna', 'POST', `/mounts/${annaMount}/revert`, {
      paths: ['a.md', 'b.md', 'Own.md', 'nothing.md'],
    });
    expect(reverted.reverted).toBe(2);
    expect(await blob('marcel', mount, 'Trip/a.md')).toBe('a\n');
    expect(await blob('marcel', mount, 'Trip/b.md')).toBe('b\n');
    expect(await blob('marcel', mount, 'Own.md')).toBe('own!\n');
    const after = await ok<UnsavedResponse>('marcel', 'GET', `/mounts/${mount}/unsaved`);
    expect(after.files.map((f) => f.path)).toEqual(['Own.md']);

    // An added file reverted is gone; a read-only share can neither revert nor save.
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'New.md', content: b64('new\n') }],
    });
    await ok('marcel', 'POST', `/mounts/${mount}/revert`, { paths: ['New.md'] });
    expect(await blob('marcel', mount, 'New.md')).toBeNull();
    await app.request(`/shares/${share.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${tokens.marcel}`, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'ro' }),
    });
    expect((await call('anna', 'POST', `/mounts/${annaMount}/revert`, { paths: ['a.md'] })).status).toBe(403);
    expect((await call('marcel', 'POST', `/mounts/${mount}/revert`, { paths: [] })).status).toBe(400);

    // The next save commits what is left, and nothing reverted.
    const last = await ok<{ commit: string }>('marcel', 'POST', `/mounts/${mount}/save`);
    expect((await git(['show', '--name-only', '--format=', last.commit], { cwd: remote })).stdout.toString()).toBe(
      'Own.md\n',
    );
  });
});

describe('a message for a save', () => {
  it('becomes the commit message, and one with nothing in it does not', async () => {
    const { remote, mount } = await vault('Messages');
    const message = async () => (await git(['log', '-1', '--format=%B', 'main'], { cwd: remote })).stdout.toString();
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'a.md', content: b64('a\n') }],
    });
    await ok('marcel', 'POST', `/mounts/${mount}/save`, {
      message: '  Packing list for the trip\r\n\r\nWith the tent.\n',
    });
    expect(await message()).toBe('Packing list for the trip\n\nWith the tent.\n');
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'update', path: 'a.md', sha: await sha('marcel', mount, 'a.md'), content: b64('b\n') }],
    });
    await ok('marcel', 'POST', `/mounts/${mount}/save`, { message: ' \n ' });
    expect(await message()).toBe('marcel: saved 1 file via Vault Colab\n');
  });
});

describe('saving by itself', () => {
  it('happens at night, after a quiet time, or never, as each repo is set', async () => {
    const night = await vault('At night');
    const idle = await vault('When quiet');
    const off = await vault('Never by itself');
    const patch = async (repoId: number, body: unknown) =>
      app.request(`/repos/${repoId}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${tokens.marcel}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await patch(idle.repoId, { autosave: 'idle', autosave_idle_minutes: 30 })).status).toBe(200);
    expect((await patch(off.repoId, { autosave: 'off' })).status).toBe(200);
    expect((await patch(off.repoId, { autosave_idle_minutes: 5 })).status).toBe(400);
    expect(repos.info(repos.row(idle.repoId)!)).toMatchObject({ autosave: 'idle', autosave_idle_minutes: 30 });
    for (const v of [night, idle, off]) {
      await ok('marcel', 'POST', `/mounts/${v.mount}/changes`, {
        changes: [{ op: 'create', path: 'a.md', content: b64('a\n') }],
      });
    }

    // At night: the repos set to it, once that night.
    const three = new Date(2099, 0, 1, 3, 5);
    const atNight = await autosave.due(three, 3);
    expect(atNight).toContain(night.repoId);
    expect(atNight).not.toContain(off.repoId);
    expect(await autosave.due(new Date(2099, 0, 1, 3, 6), 3)).not.toContain(night.repoId);

    // When quiet: not at night by itself, nor while changes are fresh, then after the repo's time.
    expect(await autosave.due(new Date(Date.now() + 60_000), new Date().getHours())).not.toContain(idle.repoId);
    const soon = new Date(Date.now() + 20 * 60_000);
    const later = new Date(Date.now() + 31 * 60_000);
    expect(await autosave.due(soon, null)).not.toContain(idle.repoId);
    expect(await autosave.due(later, null)).toContain(idle.repoId);
    // A failed try waits 15 minutes.
    autosave.failed(idle.repoId, later);
    expect(await autosave.due(new Date(later.getTime() + 60_000), null)).not.toContain(idle.repoId);
    expect(await autosave.due(new Date(later.getTime() + 16 * 60_000), null)).toContain(idle.repoId);
    // Saved: nothing left to do.
    await repos.save(repos.row(idle.repoId)!, () => true, null);
    expect(await autosave.due(new Date(later.getTime() + 20 * 60_000), null)).not.toContain(idle.repoId);
    // Never: neither at night nor when quiet.
    expect(await autosave.due(new Date(2099, 0, 2, 3, 5), 3)).not.toContain(off.repoId);
  });
});

describe("a repo's ignore list", () => {
  it('drops changes to its paths from anyone, and tells each mount what it covers there', async () => {
    const { repoId, mount } = await vault('Ignoring');
    const patch = (body: unknown) =>
      app.request(`/repos/${repoId}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${tokens.marcel}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await patch({ ignore: '!keep.md' })).status).toBe(400);
    expect((await patch({ ignore: '.trash/\n*.tmp\nTrip/drafts/\nElsewhere/x.md\n' })).status).toBe(200);
    expect(repos.info(repos.row(repoId)!).ignore).toBe('.trash/\n*.tmp\nTrip/drafts/\nElsewhere/x.md');

    const { head: before } = await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    const dropped = await ok<{ head: string }>('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        { op: 'create', path: 'scratch.tmp', content: b64('x') },
        { op: 'create', path: '.trash/old.md', content: b64('x') },
      ],
    });
    expect(dropped.head).toBe(before);
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        { op: 'create', path: 'Trip/drafts/a.md', content: b64('x') },
        { op: 'create', path: 'Trip/Plan.md', content: b64('plan\n') },
      ],
    });
    const tree = await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(tree.files.map((f) => f.path)).toEqual(['Trip/Plan.md']);
    expect(tree.ignore).toBe('.trash/\n*.tmp\nTrip/drafts/\nElsewhere/x.md');
    expect((await call('marcel', 'POST', `/mounts/${mount}/live`, { path: 'Trip/drafts/a.md' })).status).toBe(409);

    // In a folder shared from it: the list as it applies there, nothing about other folders.
    const share = await ok<{ id: number }>('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Trip',
      recipient: 'anna',
      mode: 'rw',
    });
    const annaVault = await ok<{ id: number }>('anna', 'POST', '/vaults', { name: 'Anna ignores' });
    const annaMount = (
      await ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, { vault_id: annaVault.id, name: 'Trip' })
    ).id;
    expect((await ok<TreeResponse>('anna', 'GET', `/mounts/${annaMount}/tree`)).ignore).toBe(
      '.trash/\n*.tmp\n/drafts/',
    );
    await ok('anna', 'POST', `/mounts/${annaMount}/changes`, {
      changes: [{ op: 'create', path: 'drafts/b.md', content: b64('x') }],
    });
    expect((await ok<TreeResponse>('anna', 'GET', `/mounts/${annaMount}/tree`)).files.map((f) => f.path)).toEqual([
      'Plan.md',
    ]);
  });
});

describe('a rename among the unsaved files', () => {
  it('is one entry, and a save or revert of either path takes both halves', async () => {
    const { remote, mount } = await vault('Renames');
    const text = 'a note long enough that Git finds it again by its content\n'.repeat(5);
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Old.md', content: b64(text) }],
    });
    await ok('marcel', 'POST', `/mounts/${mount}/save`);
    const rename = async () =>
      ok('marcel', 'POST', `/mounts/${mount}/changes`, {
        changes: [{ op: 'rename', from_path: 'Old.md', path: 'New.md', sha: await sha('marcel', mount, 'Old.md') }],
      });
    await rename();
    const list = await ok<UnsavedResponse>('marcel', 'GET', `/mounts/${mount}/unsaved`);
    expect(list.files.map((f) => [f.path, f.change, f.old_path, f.changed_by.map((c) => c.username)])).toEqual([
      ['New.md', 'renamed', 'Old.md', ['marcel']],
    ]);
    expect(list.files[0]!.old_sha).toBe(list.files[0]!.new_sha);

    // Reverting the new path brings the old one back too, and the other way round for a save.
    expect(
      (await ok<{ reverted: number }>('marcel', 'POST', `/mounts/${mount}/revert`, { paths: ['New.md'] })).reverted,
    ).toBe(2);
    expect(await blob('marcel', mount, 'Old.md')).toBe(text);
    expect(await blob('marcel', mount, 'New.md')).toBeNull();
    await rename();
    const saved = await ok<{ saved: number; commit: string }>('marcel', 'POST', `/mounts/${mount}/save`, {
      paths: ['Old.md'],
    });
    expect(saved.saved).toBe(2);
    expect((await git(['ls-tree', '--name-only', 'main'], { cwd: remote })).stdout.toString()).toBe('New.md\n');
  });
});
