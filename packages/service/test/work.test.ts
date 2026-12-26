import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type HeadsResponse,
  type MeResponse,
  parseConflictPath,
  type TreeResponse,
  type UnsavedResponse,
} from '@vault-collab/shared';
import { describe, expect, it } from 'vitest';
import { git } from '../src/git/exec.ts';
import { b64, type Service, useService } from './service.ts';

// docs/design/working-copy.md.

const author = { GIT_AUTHOR_NAME: 'O', GIT_AUTHOR_EMAIL: 'o@x', GIT_COMMITTER_NAME: 'O', GIT_COMMITTER_EMAIL: 'o@x' };

async function blob(s: Service, who: string, mount: number, path: string): Promise<string | null> {
  const file = (await s.ok<TreeResponse>(who, 'GET', `/mounts/${mount}/tree`)).files.find((f) => f.path === path);
  if (!file) return null;
  const res = await s.app.request(`/mounts/${mount}/blob/${file.sha}`, {
    headers: { authorization: `Bearer ${s.tokens[who]}` },
  });
  return res.text();
}

async function vault(s: Service, name: string) {
  const v = await s.vaultWithRepo('marcel', name);
  return { remote: v.remote, repoId: v.repo.id, vaultId: v.vault.id, mount: v.mount };
}

const copiesOf = (tree: TreeResponse, original: string) =>
  tree.files.map((f) => f.path).filter((path) => parseConflictPath(path)?.original === original);

/** A push from a different Git client. */
async function pushFromOutside(s: Service, remote: string, files: Record<string, string | null>) {
  const clone = await mkdtemp(join(s.root, 'outside-'));
  await git(['clone', '--quiet', remote, clone]);
  for (const [path, text] of Object.entries(files)) {
    if (text === null) await git(['rm', '--quiet', path], { cwd: clone });
    else await writeFile(join(clone, path), text);
  }
  await git(['add', '-A'], { cwd: clone });
  await git(['commit', '--quiet', '-m', 'from outside'], { cwd: clone, env: author });
  await git(['push', '--quiet', 'origin', 'main'], { cwd: clone });
}

describe('the working copy, when a different Git client changes the branch', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  it('keeps unsaved files, merges text with changes on different lines, and keeps the two versions where they overlap', async () => {
    const { remote, mount } = await vault(s, 'Moved');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        { op: 'create', path: 'Merge.md', content: b64('one\ntwo\nthree\n') },
        { op: 'create', path: 'Clash.md', content: b64('same\n') },
        { op: 'create', path: 'Gone.md', content: b64('gone\n') },
        { op: 'create', path: 'Edited.md', content: b64('edited\n') },
      ],
    });
    await s.ok('marcel', 'POST', `/mounts/${mount}/save`);

    // Unsaved: an edit on line one, a conflict, a deletion, and an edit of a file that the branch deletes.
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        {
          op: 'update',
          path: 'Merge.md',
          sha: await s.sha('marcel', mount, 'Merge.md'),
          content: b64('ONE\ntwo\nthree\n'),
        },
        { op: 'update', path: 'Clash.md', sha: await s.sha('marcel', mount, 'Clash.md'), content: b64('mine\n') },
        { op: 'delete', path: 'Gone.md', sha: await s.sha('marcel', mount, 'Gone.md') },
        {
          op: 'update',
          path: 'Edited.md',
          sha: await s.sha('marcel', mount, 'Edited.md'),
          content: b64('edited more\n'),
        },
        { op: 'create', path: 'New.md', content: b64('new\n') },
      ],
    });
    await pushFromOutside(s, remote, {
      'Merge.md': 'one\ntwo\nTHREE\n',
      'Clash.md': 'theirs\n',
      'Gone.md': 'gone, but edited outside\n',
      'Edited.md': null,
    });

    const tree = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(await blob(s, 'marcel', mount, 'Merge.md')).toBe('ONE\ntwo\nTHREE\n');
    expect(await blob(s, 'marcel', mount, 'Clash.md')).toBe('theirs\n');
    const [copy] = copiesOf(tree, 'Clash.md') as [string];
    expect(await blob(s, 'marcel', mount, copy)).toBe('mine\n');
    // An edit has priority over a deletion, in the two directions.
    expect(await blob(s, 'marcel', mount, 'Gone.md')).toBe('gone, but edited outside\n');
    expect(await blob(s, 'marcel', mount, 'Edited.md')).toBe('edited more\n');
    expect(tree.unsaved!.sort()).toEqual([copy, 'Edited.md', 'Merge.md', 'New.md'].sort());
  });

  it('keeps an unsaved conflict copy when a second push makes one more', async () => {
    const { remote, mount } = await vault(s, 'Two pushes');
    const edit = async (text: string) =>
      s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
        changes: [{ op: 'update', path: 'Plan.md', sha: await s.sha('marcel', mount, 'Plan.md'), content: b64(text) }],
      });
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Plan.md', content: b64('start\n') }],
    });
    await s.ok('marcel', 'POST', `/mounts/${mount}/save`);

    await edit('first edit\n');
    await pushFromOutside(s, remote, { 'Plan.md': 'first push\n' });
    const copies = async () => copiesOf(await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`), 'Plan.md');
    const [first] = (await copies()) as [string];
    expect(await blob(s, 'marcel', mount, first)).toBe('first edit\n');

    await edit('second edit\n');
    await pushFromOutside(s, remote, { 'Plan.md': 'second push\n' });
    expect(await blob(s, 'marcel', mount, 'Plan.md')).toBe('second push\n');
    expect(await blob(s, 'marcel', mount, first)).toBe('first edit\n');
    const others = (await copies()).filter((path) => path !== first);
    expect(others).toHaveLength(1);
    expect(await blob(s, 'marcel', mount, others[0]!)).toBe('second edit\n');
  });
});

describe('a canvas, when a different Git client changes the branch', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  it('merges by card with the unsaved version, and the result stays unsaved', async () => {
    const line = (id: string) => `\t\t{"id":"${id}","type":"text","text":"${id}","x":0,"y":0,"width":250,"height":60}`;
    const canvas = (...ids: string[]) => `{\n\t"nodes":[\n${ids.map(line).join(',\n')}\n\t],\n\t"edges":[]\n}`;
    const { remote, mount } = await vault(s, 'Canvas');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Board.canvas', content: b64(canvas('a')) }],
    });
    await s.ok('marcel', 'POST', `/mounts/${mount}/save`);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        {
          op: 'update',
          path: 'Board.canvas',
          sha: await s.sha('marcel', mount, 'Board.canvas'),
          content: b64(canvas('a', 'mine')),
        },
      ],
    });
    await pushFromOutside(s, remote, { 'Board.canvas': canvas('a', 'theirs') });
    const tree = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(tree.files.map((f) => f.path)).toEqual(['Board.canvas']);
    expect(tree.unsaved).toEqual(['Board.canvas']);
    expect(await blob(s, 'marcel', mount, 'Board.canvas')).toBe(canvas('a', 'theirs', 'mine'));
  });
});

describe('the copy on the host', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  it('is pushed as refs/vault-collab/work, and restores unsaved changes after a clone is lost', async () => {
    const { remote, repoId, mount } = await vault(s, 'Backed up');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Unsaved.md', content: b64('only on the service\n') }],
    });
    const { head } = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    await s.parts.repos.backups.run(repoId);
    expect((await git(['rev-parse', 'refs/vault-collab/work'], { cwd: remote })).stdout.toString().trim()).toBe(head);
    // The branch did not change, because there was no save.
    expect((await git(['for-each-ref', 'refs/heads'], { cwd: remote })).stdout.toString()).toBe('');

    await rm(join(s.root, 'clones', `${repoId}.git`), { recursive: true, force: true });
    expect(await blob(s, 'marcel', mount, 'Unsaved.md')).toBe('only on the service\n');
    expect((await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`)).unsaved).toEqual(['Unsaved.md']);
  });

  it('keeps unsaved changes when the repo is verified again, which makes a new clone', async () => {
    const { repoId, mount } = await vault(s, 'Verified again');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Kept.md', content: b64('kept\n') }],
    });
    await s.ok('marcel', 'POST', `/repos/${repoId}/verify`);
    expect(await blob(s, 'marcel', mount, 'Kept.md')).toBe('kept\n');
  });

  it('keeps unsaved changes when the service stopped during a verify', async () => {
    const { repoId, mount } = await vault(s, 'Stopped');
    const dir = join(s.root, 'clones', `${repoId}.git`);
    const add = (path: string) =>
      s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
        changes: [{ op: 'create', path, content: b64(`${path}\n`) }],
      });

    // The stop came before the new clone.
    await add('One.md');
    await rename(dir, `${dir}.previous`);
    await s.parts.repos.recoverClones();
    expect(existsSync(`${dir}.previous`)).toBe(false);
    expect(await blob(s, 'marcel', mount, 'One.md')).toBe('One.md\n');

    // The stop came during the new clone.
    await add('Two.md');
    await rename(dir, `${dir}.previous`);
    await mkdir(join(dir, 'objects'), { recursive: true });
    await s.parts.repos.recoverClones();
    expect(existsSync(`${dir}.previous`)).toBe(false);
    expect(await blob(s, 'marcel', mount, 'Two.md')).toBe('Two.md\n');

    // The stop came during the deletion of the old clone. The new clone is complete.
    await add('Three.md');
    await mkdir(join(`${dir}.discarded`, 'objects'), { recursive: true });
    await s.parts.repos.recoverClones();
    expect(existsSync(`${dir}.discarded`)).toBe(false);
    expect(await blob(s, 'marcel', mount, 'Three.md')).toBe('Three.md\n');

    await s.ok('marcel', 'POST', `/repos/${repoId}/verify`);
    expect((await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`)).unsaved).toEqual([
      'One.md',
      'Three.md',
      'Two.md',
    ]);
  });

  it('keeps unsaved changes when the repo gets a new URL, on a host without the backup', async () => {
    const { remote, repoId, mount } = await vault(s, 'New URL');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Saved.md', content: b64('saved\n') }],
    });
    await s.ok('marcel', 'POST', `/mounts/${mount}/save`);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Unsaved.md', content: b64('not saved yet\n') }],
    });
    // The history goes to a new host, without refs/vault-collab/*.
    const mirror = join(s.root, 'New-URL-mirror.git');
    await git(['init', '--quiet', '--bare', '--initial-branch=main', mirror]);
    await git(['push', '--quiet', mirror, 'main'], { cwd: remote });
    expect((await git(['for-each-ref', 'refs/vault-collab'], { cwd: mirror })).stdout.toString()).toBe('');

    await s.ok('marcel', 'PATCH', `/repos/${repoId}`, { url: mirror });
    // Until the verify step, the clone still contains the changes. Thus the service rejects a disconnect.
    expect((await s.call<{ error: string }>('marcel', 'DELETE', `/repos/${repoId}`)).json.error).toBe(
      'unsaved_changes',
    );
    await s.ok('marcel', 'POST', `/repos/${repoId}/verify`);
    expect(await blob(s, 'marcel', mount, 'Unsaved.md')).toBe('not saved yet\n');
    expect((await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`)).unsaved).toEqual(['Unsaved.md']);

    // A save goes to the new host.
    await s.ok('marcel', 'POST', `/mounts/${mount}/save`);
    expect((await git(['show', 'main:Unsaved.md'], { cwd: mirror })).stdout.toString()).toBe('not saved yet\n');
  });

  it('keeps unsaved changes when the repo gets a new branch', async () => {
    const { remote, repoId, mount } = await vault(s, 'Rebranched');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Saved.md', content: b64('saved\n') }],
    });
    await s.ok('marcel', 'POST', `/mounts/${mount}/save`);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Unsaved.md', content: b64('not saved yet\n') }],
    });
    await git(['branch', 'notes', 'main'], { cwd: remote });

    await s.ok('marcel', 'PATCH', `/repos/${repoId}`, { branch: 'notes' });
    await s.ok('marcel', 'POST', `/repos/${repoId}/verify`);
    expect(await blob(s, 'marcel', mount, 'Unsaved.md')).toBe('not saved yet\n');
    await s.ok('marcel', 'POST', `/mounts/${mount}/save`);
    expect((await git(['show', 'notes:Unsaved.md'], { cwd: remote })).stdout.toString()).toBe('not saved yet\n');
    expect((await git(['ls-tree', '--name-only', 'main'], { cwd: remote })).stdout.toString()).toBe('Saved.md\n');
  });
});

describe('saves', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  it('have a count for each mount in the heads of the vault, are rejected for a read-only share, and run automatically at night', async () => {
    const { remote, repoId, vaultId, mount } = await vault(s, 'Heads');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        { op: 'create', path: 'Shared/a.md', content: b64('a\n') },
        { op: 'create', path: 'Own.md', content: b64('own\n') },
      ],
    });
    const heads = await s.ok<HeadsResponse>('marcel', 'GET', `/vaults/${vaultId}/heads`);
    const { head } = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(heads.mounts).toEqual([{ id: mount, head, unsaved: 2 }]);

    const share = await s.ok<{ id: number }>('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Shared',
      recipient: 'anna',
      mode: 'ro',
    });
    const annaVault = await s.ok<{ id: number }>('anna', 'POST', '/vaults', { name: 'Anna' });
    const annaMount = (
      await s.ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, {
        vault_id: annaVault.id,
        name: 'Shared',
      })
    ).id;
    // Anna sees the unsaved file of the owner in the folder, and no other unsaved files.
    expect(
      (await s.ok<HeadsResponse>('anna', 'GET', `/vaults/${annaVault.id}/heads`)).mounts.map((m) => m.unsaved),
    ).toEqual([1]);
    expect((await s.call('anna', 'POST', `/mounts/${annaMount}/save`)).status).toBe(403);

    // The save at night, as main.ts runs it.
    expect(await s.parts.autosave.withUnsaved()).toContain(repoId);
    const saved = await s.parts.repos.save(s.parts.repos.row(repoId)!, () => true, null);
    expect(saved.saved).toBe(2);
    expect((await git(['log', '-1', '--format=%an|%s', 'main'], { cwd: remote })).stdout.toString().trim()).toBe(
      'Marcel|Initial import',
    );
    expect(await s.parts.autosave.withUnsaved()).not.toContain(repoId);
  });
});

describe('the changes that the next save commits', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  it('lists the unsaved files with the users who changed them, saves some of them, and reverts the others', async () => {
    const { remote, repoId, mount } = await vault(s, 'Review');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        { op: 'create', path: 'Trip/a.md', content: b64('a\n') },
        { op: 'create', path: 'Trip/b.md', content: b64('b\n') },
        { op: 'create', path: 'Own.md', content: b64('own\n') },
      ],
    });
    await s.ok('marcel', 'POST', `/mounts/${mount}/save`);
    const oldA = await s.sha('marcel', mount, 'Trip/a.md');

    // Anna edits in the folder that is shared with her, and Marcel also edits there.
    const share = await s.ok<{ id: number }>('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Trip',
      recipient: 'anna',
      mode: 'rw',
    });
    const annaVault = await s.ok<{ id: number }>('anna', 'POST', '/vaults', { name: 'Anna reviews' });
    const annaMount = (
      await s.ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, { vault_id: annaVault.id, name: 'Trip' })
    ).id;
    await s.ok('anna', 'POST', `/mounts/${annaMount}/changes`, {
      changes: [
        { op: 'update', path: 'a.md', sha: oldA, content: b64('a, longer from Anna\n') },
        { op: 'create', path: 'c.md', content: b64('c\n') },
      ],
    });
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        { op: 'update', path: 'Trip/a.md', sha: await s.sha('marcel', mount, 'Trip/a.md'), content: b64('a!\n') },
        { op: 'delete', path: 'Trip/b.md', sha: await s.sha('marcel', mount, 'Trip/b.md') },
        { op: 'update', path: 'Own.md', sha: await s.sha('marcel', mount, 'Own.md'), content: b64('own!\n') },
      ],
    });

    const list = await s.ok<UnsavedResponse>('marcel', 'GET', `/mounts/${mount}/unsaved`);
    expect(list.head).toBe((await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`)).head);
    expect(list.files.map((f) => [f.path, f.change, f.changed_by.map((p) => p.username)])).toEqual([
      ['Own.md', 'changed', ['marcel']],
      ['Trip/a.md', 'changed', ['anna', 'marcel']],
      ['Trip/b.md', 'deleted', ['marcel']],
      ['Trip/c.md', 'added', ['anna']],
    ]);
    const a = list.files.find((f) => f.path === 'Trip/a.md')!;
    expect(a.old_sha).toBe(oldA);
    expect(a.old_size).toBeGreaterThan(0);
    expect(a.new_size).toBeGreaterThan(0);
    expect(a.changed_by[0]).toMatchObject({ author_name: 'Anna', bytes: 20 });
    expect(list.files.find((f) => f.path === 'Trip/c.md')!.old_sha).toBeNull();

    // Anna sees only her folder, with the paths of her mount. She can read the version on the branch for a diff.
    const annas = await s.ok<UnsavedResponse>('anna', 'GET', `/mounts/${annaMount}/unsaved`);
    expect(annas.files.map((f) => f.path)).toEqual(['a.md', 'b.md', 'c.md']);
    const old = await s.app.request(`/mounts/${annaMount}/blob/${oldA}`, {
      headers: { authorization: `Bearer ${s.tokens.anna}` },
    });
    expect(await old.text()).toBe('a\n');
    // But not the version on the branch of a file outside her folder.
    const ownOld = list.files.find((f) => f.path === 'Own.md')!.old_sha!;
    const outside = await s.app.request(`/mounts/${annaMount}/blob/${ownOld}`, {
      headers: { authorization: `Bearer ${s.tokens.anna}` },
    });
    expect(outside.status).toBe(404);

    // Anna saves one of her files. Only this file goes to the branch, with her as the author.
    const saved = await s.ok<{ saved: number; commit: string }>('anna', 'POST', `/mounts/${annaMount}/save`, {
      paths: ['c.md', 'Own.md'],
    });
    expect(saved.saved).toBe(1);
    expect((await git(['show', '--name-only', '--format=%an', saved.commit], { cwd: remote })).stdout.toString()).toBe(
      'Anna\n\nTrip/c.md\n',
    );

    // Anna reverts the deletion by Marcel and their edit. For all users, the files are the same as on the branch.
    const reverted = await s.ok<{ reverted: number }>('anna', 'POST', `/mounts/${annaMount}/revert`, {
      paths: ['a.md', 'b.md', 'Own.md', 'nothing.md'],
    });
    expect(reverted.reverted).toBe(2);
    expect(await blob(s, 'marcel', mount, 'Trip/a.md')).toBe('a\n');
    expect(await blob(s, 'marcel', mount, 'Trip/b.md')).toBe('b\n');
    expect(await blob(s, 'marcel', mount, 'Own.md')).toBe('own!\n');
    const after = await s.ok<UnsavedResponse>('marcel', 'GET', `/mounts/${mount}/unsaved`);
    expect(after.files.map((f) => f.path)).toEqual(['Own.md']);

    // The revert of an added file removes it. A read-only share cannot revert or save.
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'New.md', content: b64('new\n') }],
    });
    await s.ok('marcel', 'POST', `/mounts/${mount}/revert`, { paths: ['New.md'] });
    expect(await blob(s, 'marcel', mount, 'New.md')).toBeNull();
    await s.app.request(`/shares/${share.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${s.tokens.marcel}`, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'ro' }),
    });
    expect((await s.call('anna', 'POST', `/mounts/${annaMount}/revert`, { paths: ['a.md'] })).status).toBe(403);
    expect((await s.call('marcel', 'POST', `/mounts/${mount}/revert`, { paths: [] })).status).toBe(400);

    // The next save commits the remaining changes, without those that were reverted.
    const last = await s.ok<{ commit: string }>('marcel', 'POST', `/mounts/${mount}/save`);
    expect((await git(['show', '--name-only', '--format=', last.commit], { cwd: remote })).stdout.toString()).toBe(
      'Own.md\n',
    );
  });
});

describe('a message for a save', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  it('becomes the commit message, but not if it is empty', async () => {
    const { remote, mount } = await vault(s, 'Messages');
    const message = async () => (await git(['log', '-1', '--format=%B', 'main'], { cwd: remote })).stdout.toString();
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'a.md', content: b64('a\n') }],
    });
    await s.ok('marcel', 'POST', `/mounts/${mount}/save`, {
      message: '  Packing list for the trip\r\n\r\nWith the tent.\n',
    });
    expect(await message()).toBe('Packing list for the trip\n\nWith the tent.\n');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'update', path: 'a.md', sha: await s.sha('marcel', mount, 'a.md'), content: b64('b\n') }],
    });
    await s.ok('marcel', 'POST', `/mounts/${mount}/save`, { message: ' \n ' });
    expect(await message()).toBe('marcel: saved 1 file via Vault Collab\n');
  });
});

describe('an automatic save', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  it('occurs at night, after a time without changes, or never, as each repo is set', async () => {
    const night = await vault(s, 'At night');
    const idle = await vault(s, 'When quiet');
    const off = await vault(s, 'Never by itself');
    const patch = async (repoId: number, body: unknown) =>
      s.app.request(`/repos/${repoId}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${s.tokens.marcel}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await patch(idle.repoId, { autosave: 'idle', autosave_idle_minutes: 30 })).status).toBe(200);
    expect((await patch(off.repoId, { autosave: 'off' })).status).toBe(200);
    expect((await patch(off.repoId, { autosave_idle_minutes: 5 })).status).toBe(400);
    expect(await s.parts.repos.info(s.parts.repos.row(idle.repoId)!)).toMatchObject({
      autosave: 'idle',
      autosave_idle_minutes: 30,
    });
    for (const v of [night, idle, off]) {
      await s.ok('marcel', 'POST', `/mounts/${v.mount}/changes`, {
        changes: [{ op: 'create', path: 'a.md', content: b64('a\n') }],
      });
    }

    // At night: the repos with this setting, one time in that night.
    const three = new Date(2099, 0, 1, 3, 5);
    const atNight = await s.parts.autosave.due(three, 3);
    expect(atNight).toContain(night.repoId);
    expect(atNight).not.toContain(off.repoId);
    expect(await s.parts.autosave.due(new Date(2099, 0, 1, 3, 6), 3)).not.toContain(night.repoId);

    // After a time without changes: not at night, and not while changes are new, but after the time of the repo.
    expect(await s.parts.autosave.due(new Date(Date.now() + 60_000), new Date().getHours())).not.toContain(idle.repoId);
    const soon = new Date(Date.now() + 20 * 60_000);
    const later = new Date(Date.now() + 31 * 60_000);
    expect(await s.parts.autosave.due(soon, null)).not.toContain(idle.repoId);
    expect(await s.parts.autosave.due(later, null)).toContain(idle.repoId);
    // After an error, the next attempt waits.
    s.parts.autosave.failed(idle.repoId, later);
    expect(await s.parts.autosave.due(new Date(later.getTime() + 60_000), null)).not.toContain(idle.repoId);
    expect(await s.parts.autosave.due(new Date(later.getTime() + 16 * 60_000), null)).toContain(idle.repoId);
    await s.parts.repos.save(s.parts.repos.row(idle.repoId)!, () => true, null);
    expect(await s.parts.autosave.due(new Date(later.getTime() + 20 * 60_000), null)).not.toContain(idle.repoId);
    // Never: not at night, and not after a time without changes.
    expect(await s.parts.autosave.due(new Date(2099, 0, 2, 3, 5), 3)).not.toContain(off.repoId);
  });
});

describe('the ignore list of a repo', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  it('discards changes to its paths from all users, and tells each mount the part that applies there', async () => {
    const { repoId, mount } = await vault(s, 'Ignoring');
    const patch = (body: unknown) =>
      s.app.request(`/repos/${repoId}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${s.tokens.marcel}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await patch({ ignore: '!keep.md' })).status).toBe(400);
    expect((await patch({ ignore: '.trash/\n*.tmp\nTrip/drafts/\nElsewhere/x.md\n' })).status).toBe(200);
    expect((await s.parts.repos.info(s.parts.repos.row(repoId)!)).ignore).toBe(
      '.trash/\n*.tmp\nTrip/drafts/\nElsewhere/x.md',
    );

    const { head: before } = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    const dropped = await s.ok<{ head: string }>('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        { op: 'create', path: 'scratch.tmp', content: b64('x') },
        { op: 'create', path: '.trash/old.md', content: b64('x') },
      ],
    });
    expect(dropped.head).toBe(before);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        { op: 'create', path: 'Trip/drafts/a.md', content: b64('x') },
        { op: 'create', path: 'Trip/Plan.md', content: b64('plan\n') },
      ],
    });
    const tree = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(tree.files.map((f) => f.path)).toEqual(['Trip/Plan.md']);
    expect(tree.ignore).toBe('.trash/\n*.tmp\nTrip/drafts/\nElsewhere/x.md');
    expect((await s.call('marcel', 'POST', `/mounts/${mount}/live`, { path: 'Trip/drafts/a.md' })).status).toBe(409);

    // In a folder that is shared from the repo: only the part of the list that
    // applies there, without data about other folders.
    const share = await s.ok<{ id: number }>('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Trip',
      recipient: 'anna',
      mode: 'rw',
    });
    const annaVault = await s.ok<{ id: number }>('anna', 'POST', '/vaults', { name: 'Anna ignores' });
    const annaMount = (
      await s.ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, { vault_id: annaVault.id, name: 'Trip' })
    ).id;
    expect((await s.ok<TreeResponse>('anna', 'GET', `/mounts/${annaMount}/tree`)).ignore).toBe(
      '.trash/\n*.tmp\n/drafts/',
    );
    await s.ok('anna', 'POST', `/mounts/${annaMount}/changes`, {
      changes: [{ op: 'create', path: 'drafts/b.md', content: b64('x') }],
    });
    expect((await s.ok<TreeResponse>('anna', 'GET', `/mounts/${annaMount}/tree`)).files.map((f) => f.path)).toEqual([
      'Plan.md',
    ]);
  });
});

describe('a rename among the unsaved files', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  it('is one entry, and a save or a revert of one of its paths includes the two paths', async () => {
    const { remote, vaultId, mount } = await vault(s, 'Renames');
    const text = 'a note long enough that Git finds it again by its content\n'.repeat(5);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Old.md', content: b64(text) }],
    });
    await s.ok('marcel', 'POST', `/mounts/${mount}/save`);
    const rename = async () =>
      s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
        changes: [{ op: 'rename', from_path: 'Old.md', path: 'New.md', sha: await s.sha('marcel', mount, 'Old.md') }],
      });
    await rename();
    const list = await s.ok<UnsavedResponse>('marcel', 'GET', `/mounts/${mount}/unsaved`);
    expect(list.files.map((f) => [f.path, f.change, f.old_path, f.changed_by.map((c) => c.username)])).toEqual([
      ['New.md', 'renamed', 'Old.md', ['marcel']],
    ]);
    expect(list.files[0]!.old_sha).toBe(list.files[0]!.new_sha);
    const unsaved = async () =>
      (await s.ok<HeadsResponse>('marcel', 'GET', `/vaults/${vaultId}/heads`)).mounts.find((m) => m.id === mount)!
        .unsaved;
    expect(await unsaved()).toBe(1);

    // A revert of the new path also restores the old path. A save of the old path also includes the new path.
    expect(
      (await s.ok<{ reverted: number }>('marcel', 'POST', `/mounts/${mount}/revert`, { paths: ['New.md'] })).reverted,
    ).toBe(1);
    expect(await unsaved()).toBe(0);
    expect(await blob(s, 'marcel', mount, 'Old.md')).toBe(text);
    expect(await blob(s, 'marcel', mount, 'New.md')).toBeNull();
    await rename();
    const saved = await s.ok<{ saved: number; commit: string }>('marcel', 'POST', `/mounts/${mount}/save`, {
      paths: ['Old.md'],
    });
    expect(saved.saved).toBe(1);
    expect((await git(['log', '-1', '--format=%s', 'main'], { cwd: remote })).stdout.toString()).toBe(
      'marcel: saved 1 file via Vault Collab\n',
    );
    expect((await git(['ls-tree', '--name-only', 'main'], { cwd: remote })).stdout.toString()).toBe('New.md\n');
  });
});

describe('a push that the host rejects', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  it('gives the reason of the host to the owner, not to a recipient, until a save is successful', async () => {
    const { remote, repoId, mount } = await vault(s, 'Protected');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Trip/a.md', content: b64('a\n') }],
    });
    const share = await s.ok<{ id: number }>('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Trip',
      recipient: 'anna',
      mode: 'rw',
    });
    const annas = await s.ok<{ id: number }>('anna', 'POST', '/vaults', { name: 'Anna saves' });
    const { id } = await s.ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, {
      vault_id: annas.id,
      name: 'Trip',
    });
    const hook = join(remote, 'hooks', 'pre-receive');
    await mkdir(join(remote, 'hooks'), { recursive: true });
    await writeFile(
      hook,
      '#!/bin/sh\necho x >> "$GIT_DIR/attempts"\necho "GH006: the branch is protected" >&2\nexit 1\n',
      {
        mode: 0o755,
      },
    );

    const detail = async () => (await s.ok<MeResponse>('marcel', 'GET', '/me')).repos[0]!.state_detail;
    const refused = await s.call<{ error: string; message: string }>('marcel', 'POST', `/mounts/${mount}/save`);
    expect([refused.status, refused.json.error]).toEqual([502, 'push_rejected']);
    expect(refused.json.message).toContain('GH006: the branch is protected');
    expect(await detail()).toMatch(/^the last save was not successful at .*GH006/s);
    // The branch did not move. Thus there is only one attempt.
    expect(await readFile(join(remote, 'attempts'), 'utf8')).toBe('x\n');
    const recipient = await s.call<{ error: string; message: string }>('anna', 'POST', `/mounts/${id}/save`);
    expect(recipient.json.error).toBe('push_rejected');
    expect(recipient.json.message).not.toContain('GH006');

    await rm(hook);
    expect(await s.save('marcel', mount)).toMatchObject({ saved: 1 });
    expect(await detail()).toBeNull();
  });

  it('removes the note about a backup after a successful backup, and no other note', async () => {
    const { remote, repoId, mount } = await vault(s, 'Backup note');
    const row = () => s.parts.repos.row(repoId)!;
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'a.md', content: b64('a\n') }],
    });
    const hook = join(remote, 'hooks', 'pre-receive');
    await mkdir(join(remote, 'hooks'), { recursive: true });
    await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await s.parts.repos.backups.run(repoId);
    expect(row().state_detail).toMatch(/^the backup of unsaved changes/);
    await rm(hook);
    await s.parts.repos.backups.run(repoId);
    expect(row().state_detail).toBeNull();

    const note = 'history rewritten at 2026-12-01';
    s.db.run('UPDATE repos SET state_detail = ? WHERE id = ?', note, repoId);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'b.md', content: b64('b\n') }],
    });
    await s.parts.repos.backups.run(repoId);
    await s.save('marcel', mount);
    expect(row().state_detail).toBe(note);
  });
});

describe('a share whose folder is missing', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  it('is still a share: the folder and the folders in it cannot be shared a second time', async () => {
    const { repoId, mount } = await vault(s, 'Broken');
    const create = (path: string) =>
      s.ok('marcel', 'POST', `/mounts/${mount}/changes`, { changes: [{ op: 'create', path, content: b64('a\n') }] });
    const offer = (path: string) =>
      s.call<{ id: number; error: string }>('marcel', 'POST', '/shares', {
        repo_id: repoId,
        path,
        recipient: 'anna',
        mode: 'rw',
      });
    await create('Trip/In/a.md');
    const { id } = (await offer('Trip')).json;
    s.db.run("UPDATE shares SET state = 'broken' WHERE id = ?", id);
    expect((await offer('Trip')).json.error).toBe('already_shared');
    expect((await offer('Trip/In')).json.error).toBe('nested_share');
    await s.ok('marcel', 'DELETE', `/shares/${id}`);
    expect((await offer('Trip')).status).toBeLessThan(300);
  });
});
