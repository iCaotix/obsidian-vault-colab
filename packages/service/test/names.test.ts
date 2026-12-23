import { join } from 'node:path';
import type { TreeResponse, UnsavedResponse } from '@vault-collab/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { git } from '../src/git/exec.ts';
import { commitTo, rawPaths } from './outside.ts';
import { b64, useService } from './service.ts';

// Names that a different Git client pushed: in decomposed Unicode (NFD), with a
// different letter case, and a very large number of them.

const MAIN = 'refs/heads/main';
const WORK = 'refs/vault-collab/work';
const nfd = (text: string) => text.normalize('NFD');

describe('names in decomposed Unicode', () => {
  const s = useService({ people: ['marcel', 'anna'] });
  let remote: string;
  let clone: string;
  let mount: number;
  let repoId: number;
  const change = (who: string, id: number, ...changes: unknown[]) =>
    s.ok(who, 'POST', `/mounts/${id}/changes`, { changes });
  const paths = async (who: string, id: number) =>
    (await s.ok<TreeResponse>(who, 'GET', `/mounts/${id}/tree`)).files.map((f) => f.path).sort();
  const text = async (repo: string, ref: string, path: string) =>
    (await git(['show', `${ref}:${path}`], { cwd: repo })).stdout.toString();

  beforeAll(async () => {
    const v = await s.vaultWithRepo('marcel', 'Names');
    [remote, mount, repoId] = [v.remote, v.mount, v.repo.id];
    clone = join(s.root, 'clones', `${repoId}.git`);
    await change('marcel', mount, { op: 'create', path: 'README.md', content: b64('readme\n') });
    await s.save('marcel', mount);
    await commitTo(remote, MAIN, [
      [nfd('Übung/Käse.md'), 'one\ntwo\nthree\n'],
      [nfd('Übung/Löschen.md'), 'delete\n'],
      [nfd('Übung/Größe.md'), 'rename\n'],
    ]);
  });

  it('are in NFC for the devices', async () => {
    expect(await paths('marcel', mount)).toEqual(
      ['README.md', 'Übung/Größe.md', 'Übung/Käse.md', 'Übung/Löschen.md'].sort(),
    );
  });

  it('stay in the form of Git after an edit, and new files go into the same folder', async () => {
    await change(
      'marcel',
      mount,
      {
        op: 'update',
        path: 'Übung/Käse.md',
        sha: await s.sha('marcel', mount, 'Übung/Käse.md'),
        content: b64('ONE\ntwo\nthree\n'),
      },
      { op: 'delete', path: 'Übung/Löschen.md', sha: await s.sha('marcel', mount, 'Übung/Löschen.md') },
      {
        op: 'rename',
        from_path: 'Übung/Größe.md',
        path: 'Übung/Maß.md',
        sha: await s.sha('marcel', mount, 'Übung/Größe.md'),
      },
      { op: 'create', path: 'Übung/Tür/Neu.md', content: b64('new\n') },
    );
    const folder = nfd('Übung');
    expect(await rawPaths(clone, WORK)).toEqual(
      ['README.md', nfd('Übung/Käse.md'), `${folder}/Maß.md`, `${folder}/Tür/Neu.md`].sort(),
    );
    const { files } = await s.ok<UnsavedResponse>('marcel', 'GET', `/mounts/${mount}/unsaved`);
    expect(files.map((f) => [f.path, f.change, f.changed_by[0]?.username])).toEqual([
      ['Übung/Käse.md', 'changed', 'marcel'],
      ['Übung/Löschen.md', 'deleted', 'marcel'],
      ['Übung/Maß.md', 'renamed', 'marcel'],
      ['Übung/Tür/Neu.md', 'added', 'marcel'],
    ]);
  });

  it('merge when a different client also changed the file, also in its other form', async () => {
    await commitTo(remote, MAIN, [[nfd('Übung/Käse.md'), 'one\ntwo\nTHREE\n']]);
    await paths('marcel', mount);
    expect(await text(clone, WORK, nfd('Übung/Käse.md'))).toBe('ONE\ntwo\nTHREE\n');
    // The client then changes the name to NFC.
    await commitTo(remote, MAIN, [
      [nfd('Übung/Käse.md'), null],
      ['Übung/Käse.md', 'one\ntwo\nTHREE!\n'],
    ]);
    expect((await paths('marcel', mount)).filter((p) => p.endsWith('Käse.md'))).toEqual(['Übung/Käse.md']);
    expect(await text(clone, WORK, 'Übung/Käse.md')).toBe('ONE\ntwo\nTHREE!\n');
  });

  it('save some files and revert others by their NFC paths', async () => {
    const saved = await s.ok<{ saved: number }>('marcel', 'POST', `/mounts/${mount}/save`, {
      paths: ['Übung/Käse.md'],
    });
    expect(saved.saved).toBe(1);
    expect(await text(remote, MAIN, 'Übung/Käse.md')).toBe('ONE\ntwo\nTHREE!\n');
    const reverted = await s.ok<{ reverted: number }>('marcel', 'POST', `/mounts/${mount}/revert`, {
      paths: ['Übung/Löschen.md'],
    });
    expect(reverted.reverted).toBe(1);
    expect(await rawPaths(clone, WORK)).toContain(nfd('Übung/Löschen.md'));
    await s.save('marcel', mount);
    expect((await s.ok<UnsavedResponse>('marcel', 'GET', `/mounts/${mount}/unsaved`)).files).toEqual([]);
  });

  it('are the folder of a share and its files', async () => {
    await commitTo(remote, MAIN, [[nfd('Büro/Pläne/Fünf.md'), 'five\n']]);
    const share = await s.ok<{ id: number }>('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Büro/Pläne',
      recipient: 'anna',
      mode: 'rw',
    });
    const vault = await s.ok<{ id: number }>('anna', 'POST', '/vaults', { name: 'Anna' });
    const { id } = await s.ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, {
      vault_id: vault.id,
      name: 'Pläne',
    });
    expect(await paths('anna', id)).toEqual(['Fünf.md']);
    await change(
      'anna',
      id,
      { op: 'update', path: 'Fünf.md', sha: await s.sha('anna', id, 'Fünf.md'), content: b64('5\n') },
      { op: 'create', path: 'Zwölf.md', content: b64('12\n') },
    );
    expect(await rawPaths(clone, WORK)).toEqual(
      expect.arrayContaining([nfd('Büro/Pläne/Fünf.md'), `${nfd('Büro/Pläne')}/Zwölf.md`]),
    );
    expect(await s.save('anna', id)).toMatchObject({ saved: 2 });
    expect(await text(remote, MAIN, nfd('Büro/Pläne/Fünf.md'))).toBe('5\n');
  });

  it('do not sync when Git has the two forms of one name, and do not stop the other files', async () => {
    await commitTo(remote, MAIN, [
      ['Zwei/Ähnlich.md', 'nfc\n'],
      [nfd('Zwei/Ähnlich.md'), 'nfd\n'],
    ]);
    expect((await paths('marcel', mount)).filter((p) => p.startsWith('Zwei'))).toEqual([
      'Zwei/Ähnlich.md',
      'Zwei/Ähnlich.md',
    ]);
    const sha = await s.sha('marcel', mount, 'Zwei/Ähnlich.md');
    for (const op of [
      { op: 'delete', path: 'Zwei/Ähnlich.md', sha },
      { op: 'update', path: 'Zwei/Ähnlich.md', sha, content: b64('x\n') },
    ]) {
      const refused = await s.call<{ error: string }>('marcel', 'POST', `/mounts/${mount}/changes`, { changes: [op] });
      expect([refused.status, refused.json.error]).toEqual([409, 'case_collision']);
    }
    await change('marcel', mount, { op: 'create', path: 'Zwei/Neu.md', content: b64('new\n') });
    await s.save('marcel', mount);
    expect(await rawPaths(remote, MAIN)).toEqual(
      expect.arrayContaining(['Zwei/Ähnlich.md', nfd('Zwei/Ähnlich.md'), 'Zwei/Neu.md']),
    );
  });
});

describe('names that are different only in letter case', () => {
  const s = useService({ people: ['marcel'] });

  it('reject only the changes to these files', async () => {
    const { remote, mount } = await s.vaultWithRepo('marcel', 'Case');
    const change = (...changes: unknown[]) =>
      s.call<{ error: string; paths: string[] }>('marcel', 'POST', `/mounts/${mount}/changes`, { changes });
    await change({ op: 'create', path: 'Other.md', content: b64('other\n') });
    await s.save('marcel', mount);
    await commitTo(remote, MAIN, [
      ['README.md', 'loud\n'],
      ['Readme.md', 'quiet\n'],
    ]);
    const sha = (path: string) => s.sha('marcel', mount, path);
    expect(
      (await change({ op: 'update', path: 'Other.md', sha: await sha('Other.md'), content: b64('x\n') })).status,
    ).toBe(200);
    const edit = await change({ op: 'update', path: 'README.md', sha: await sha('README.md'), content: b64('x\n') });
    expect([edit.status, edit.json.error, edit.json.paths.sort()]).toEqual([
      409,
      'case_collision',
      ['README.md', 'Readme.md'],
    ]);
    const third = await change({ op: 'create', path: 'other.MD', content: b64('x\n') });
    expect(third.json.error).toBe('case_collision');
    // A deletion ends the group.
    expect((await change({ op: 'delete', path: 'Readme.md', sha: await sha('Readme.md') })).status).toBe(200);
    expect(
      (await change({ op: 'update', path: 'README.md', sha: await sha('README.md'), content: b64('x\n') })).status,
    ).toBe(200);
  });
});

describe('a very large number of changed files', () => {
  const s = useService({ people: ['marcel'] });
  // More than the limit of Linux (2 MiB) and of macOS (1 MiB) for the arguments of a process.
  const many = Array.from({ length: 18_000 }, (_, i) => `Import/${'long folder name '.repeat(7)}/note ${i}.md`);

  it('saves, follows the branch and reverts', async () => {
    const { remote, repo, mount } = await s.vaultWithRepo('marcel', 'Import');
    const clone = join(s.root, 'clones', `${repo.id}.git`);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'README.md', content: b64('readme\n') }],
    });
    await s.save('marcel', mount);
    const unsaved = async (text: string) => {
      const base = (await git(['rev-parse', `${WORK}^`], { cwd: clone })).stdout.toString().trim();
      await commitTo(
        clone,
        WORK,
        many.map((path) => [path, text] as const),
        base,
      );
    };

    await unsaved('one\n');
    await commitTo(remote, MAIN, [['README.md', 'from outside\n']]);
    const tree = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(tree.unsaved).toHaveLength(many.length);
    expect(await s.save('marcel', mount)).toMatchObject({ saved: many.length });
    expect(await rawPaths(remote, MAIN)).toHaveLength(many.length + 1);

    await unsaved('two\n');
    // The longest list that the service accepts.
    const reverted = await s.ok<{ reverted: number }>('marcel', 'POST', `/mounts/${mount}/revert`, {
      paths: many.slice(0, 10_000),
    });
    expect(reverted.reverted).toBe(10_000);
    const some = await s.ok<{ saved: number }>('marcel', 'POST', `/mounts/${mount}/save`, { paths: many.slice(8_000) });
    expect(some.saved).toBe(many.length - 10_000);
  });
});
