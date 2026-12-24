import type {
  DeletedResponse,
  FileHistoryResponse,
  RestoreResponse,
  SavedCommitsResponse,
  TreeResponse,
} from '@vault-collab/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { git } from '../src/git/exec.ts';
import { commitTo } from './outside.ts';
import { b64, type Service, useService } from './service.ts';

// The file history, restore and undo (docs/design/history.md).

/** A vault of marcel with helpers for its files. */
async function vault(s: Service, name: string) {
  const { remote, mount, repo } = await s.vaultWithRepo('marcel', name);
  const tree = async () => (await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`)).files;
  const sha = async (path: string) => (await tree()).find((f) => f.path === path)?.sha;
  return {
    remote,
    mount,
    repoId: repo.id,
    paths: async () => (await tree()).map((f) => f.path).sort(),
    sha,
    text: async (path: string) => {
      const res = await s.app.request(`/mounts/${mount}/blob/${await sha(path)}`, {
        headers: { authorization: `Bearer ${s.tokens.marcel}` },
      });
      return res.text();
    },
    /** Null deletes a file, and `{ from }` moves it. */
    change: async (files: Record<string, string | null | { from: string }>) => {
      const changes = [];
      for (const [path, content] of Object.entries(files)) {
        const at = await sha(path);
        if (content === null) changes.push({ op: 'delete', path, sha: at });
        else if (typeof content === 'object')
          changes.push({ op: 'rename', from_path: content.from, path, sha: await sha(content.from) });
        else if (at) changes.push({ op: 'update', path, sha: at, content: b64(content) });
        else changes.push({ op: 'create', path, content: b64(content) });
      }
      await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, { changes });
    },
    save: async (message: string) =>
      (await s.ok<{ commit: string }>('marcel', 'POST', `/mounts/${mount}/save`, { message })).commit,
    history: (path: string) =>
      s.ok<FileHistoryResponse>('marcel', 'GET', `/mounts/${mount}/history?path=${encodeURIComponent(path)}`),
    deleted: async () => (await s.ok<DeletedResponse>('marcel', 'GET', `/mounts/${mount}/deleted`)).files,
    commits: async () => (await s.ok<SavedCommitsResponse>('marcel', 'GET', `/mounts/${mount}/commits`)).commits,
    restore: (...files: { path: string; commit: string; from_path?: string }[]) =>
      s.ok<RestoreResponse>('marcel', 'POST', `/mounts/${mount}/restore`, { files }),
    undo: (commit: string) => s.ok<RestoreResponse>('marcel', 'POST', `/mounts/${mount}/undo`, { commit }),
    old: async (commit: string, path: string) => {
      const res = await s.app.request(`/mounts/${mount}/history/${commit}/file?path=${encodeURIComponent(path)}`, {
        headers: { authorization: `Bearer ${s.tokens.marcel}` },
      });
      return { status: res.status, text: await res.text() };
    },
  };
}
type TestVault = Awaited<ReturnType<typeof vault>>;

describe('the history of a file', () => {
  const s = useService({ people: ['marcel', 'anna'] });
  let v: TestVault;
  let first: string;

  beforeAll(async () => {
    v = await vault(s, 'History');
    // Git reads the brackets as a pattern in some commands.
    await v.change({ 'Plan [a].md': 'one\n', 'Plan a.md': 'other\n', 'Trip/x.md': 'x\n' });
    first = await v.save('First');
    await v.change({ 'Notes/Plan.md': { from: 'Plan [a].md' } });
    await v.save('Move');
    await v.change({ 'Notes/Plan.md': 'two\n' });
    await v.save('Edit');
  });

  it('contains its versions under all its names, with the author and the message of each save', async () => {
    const { current, versions, more } = await v.history('Notes/Plan.md');
    expect(versions.map((x) => [x.message, x.change, x.path, x.size])).toEqual([
      ['Edit', 'changed', 'Notes/Plan.md', 4],
      ['Move', 'renamed', 'Notes/Plan.md', 4],
      ['First', 'added', 'Plan [a].md', 4],
    ]);
    expect(versions[0]).toMatchObject({ author: 'Marcel', sha: await v.sha('Notes/Plan.md') });
    expect(current).toEqual({ sha: versions[0]!.sha, size: 4 });
    expect(more).toBe(false);
    expect((await v.history('No such file.md')).versions).toEqual([]);
  });

  it('gives the content of a version, but only of the branch and only of a file in the commit', async () => {
    expect(await v.old(first, 'Plan [a].md')).toEqual({ status: 200, text: 'one\n' });
    expect((await v.old(first, 'Notes/Plan.md')).status).toBe(404);
    expect((await v.old('0'.repeat(40), 'Plan a.md')).status).toBe(404);
    expect((await v.old('main', 'Plan a.md')).status).toBe(404);
    await commitTo(v.remote, 'refs/heads/secret', [['Plan a.md', 'secret\n']], 'main');
    const secret = (await git(['rev-parse', 'secret'], { cwd: v.remote })).stdout.toString().trim();
    await v.paths();
    expect((await v.old(secret, 'Plan a.md')).status).toBe(404);
  });

  it('restores a version as an unsaved change, at the current path of the file', async () => {
    expect(await v.restore({ path: 'Notes/Plan.md', commit: first, from_path: 'Plan [a].md' })).toMatchObject({
      changed: 1,
      kept: [],
    });
    expect(await v.text('Notes/Plan.md')).toBe('one\n');
    expect(await v.paths()).toEqual(['Notes/Plan.md', 'Plan a.md', 'Trip/x.md']);
    const { files } = await s.ok<{ files: { path: string; changed_by: { username: string }[] }[] }>(
      'marcel',
      'GET',
      `/mounts/${v.mount}/unsaved`,
    );
    expect(files.map((f) => [f.path, f.changed_by[0]!.username])).toEqual([['Notes/Plan.md', 'marcel']]);
    // The same version again is no change.
    expect((await v.restore({ path: 'Notes/Plan.md', commit: first, from_path: 'Plan [a].md' })).changed).toBe(0);
  });

  it('is not available to a recipient, also not for files in the shared folder', async () => {
    const share = await s.ok<{ id: number }>('marcel', 'POST', '/shares', {
      repo_id: v.repoId,
      path: 'Trip',
      recipient: 'anna',
      mode: 'rw',
    });
    const own = await s.ok<{ id: number }>('anna', 'POST', '/vaults', { name: 'Anna' });
    const { id } = await s.ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, {
      vault_id: own.id,
      name: 'Trip',
    });
    for (const [method, path, body] of [
      ['GET', 'history?path=x.md'],
      ['GET', 'deleted'],
      ['GET', 'commits'],
      ['GET', `history/${first}/file?path=x.md`],
      ['POST', 'restore', { files: [{ path: 'x.md', commit: first }] }],
      ['POST', 'undo', { commit: first }],
    ] as const) {
      expect((await s.call('anna', method, `/mounts/${id}/${path}`, body)).status, path).toBe(403);
      expect((await s.call('anna', method, `/mounts/${v.mount}/${path}`, body)).status, path).toBe(404);
    }
  });
});

describe('deleted files', () => {
  const s = useService({ people: ['marcel'] });

  it('are in the list with the last deletion first, but not a file that moved or that is there again', async () => {
    const v = await vault(s, 'Deleted');
    await v.change({ 'a.md': 'a\n', 'b.md': 'b\n', 'moved.md': 'm\n', 'back.md': 'x\n', 'c.md': 'c\n', 'd.md': 'd\n' });
    await v.save('Start');
    await v.change({ 'a.md': null, 'back.md': null, 'new/moved.md': { from: 'moved.md' } });
    await v.save('Delete');
    await v.change({ 'BACK.md': 'again\n' });
    await v.save('Back');
    await v.change({ 'b.md': null });
    await v.save('Delete b');
    await v.change({ 'c.md': null, 'new/d.md': { from: 'd.md' } });

    const files = await v.deleted();
    expect(files.map((f) => [f.path, f.reason, f.author, f.size])).toEqual([
      ['c.md', 'unsaved', 'marcel', 2],
      ['b.md', 'saved', 'Marcel', 2],
      ['a.md', 'saved', 'Marcel', 2],
    ]);
    for (const f of files) expect((await v.old(f.commit, f.path)).text).toBe(`${f.path[0]}\n`);
    expect(await v.restore(...files.map(({ path, commit }) => ({ path, commit })))).toMatchObject({ changed: 3 });
    expect(await v.paths()).toEqual(['BACK.md', 'a.md', 'b.md', 'c.md', 'new/d.md', 'new/moved.md']);
    expect(await v.deleted()).toEqual([]);
  });

  it('keep a file with a similar name, a file at the place of a folder, and ignored paths', async () => {
    const v = await vault(s, 'Similar');
    await v.change({ 'note.md': '1\n', 'x/deep.md': '2\n', y: '3\n', 'log.tmp': '4\n', 'z.md': '5\n' });
    const start = await v.save('Start');
    await v.change({ 'note.md': null, 'x/deep.md': null, y: null, 'log.tmp': null });
    await v.save('Delete');
    await v.change({ 'Note.md': 'new\n', x: 'a file\n', 'y/in.md': 'a folder\n' });
    await s.ok('marcel', 'PATCH', `/repos/${v.repoId}`, { ignore: '*.tmp' });
    const before = await v.paths();
    const paths = ['note.md', 'x/deep.md', 'y', 'log.tmp'];
    const { changed, kept } = await v.restore(...paths.map((path) => ({ path, commit: start })));
    expect([changed, kept]).toEqual([0, paths]);
    expect(await v.paths()).toEqual(before);
  });

  it('come back after a force push, also after a new verify of the repo', async () => {
    const v = await vault(s, 'Forced');
    await v.change({ 'keep.md': 'k\n' });
    const start = await v.save('Start');
    await v.change({ 'lost.md': 'l\n', 'keep.md': 'k2\n' });
    await v.save('Lost');
    await git(['update-ref', 'refs/heads/main', start], { cwd: v.remote });
    await commitTo(v.remote, 'refs/heads/main', [['other.md', 'o\n']]);
    expect(await v.paths()).toEqual(['keep.md', 'other.md']);
    await s.ok('marcel', 'POST', `/repos/${v.repoId}/verify`);

    const [lost, ...rest] = await v.deleted();
    expect(rest).toEqual([]);
    expect(lost).toMatchObject({ path: 'lost.md', reason: 'force-push', author: null, at: null });
    // The history of a file also has the versions that the force push removed.
    expect((await v.history('keep.md')).versions.map((x) => x.message)).toEqual(['Lost', 'Start']);
    await v.restore({ path: 'lost.md', commit: lost!.commit });
    expect(await v.text('lost.md')).toBe('l\n');
    await v.save('Restored');
    expect((await git(['show', 'main:lost.md'], { cwd: v.remote })).stdout.toString()).toBe('l\n');
  });
});

describe('undo of a save', () => {
  const s = useService({ people: ['marcel'] });

  it('lists the saves with their files. The first commit has no undo', async () => {
    const v = await vault(s, 'Commits');
    expect(await v.commits()).toEqual([]);
    await v.change({ 'a.md': 'a\n', 'b.md': 'b\n' });
    const first = await v.save('Start\n\nMore text');
    await v.change({ 'c.md': { from: 'a.md' }, 'b.md': null });
    await v.save('Work');
    expect((await v.commits()).map((c) => [c.message, c.author, c.files, c.file_count, c.can_undo])).toEqual([
      [
        'Work',
        'Marcel',
        [
          { path: 'b.md', change: 'deleted' },
          { path: 'c.md', change: 'renamed' },
        ],
        2,
        true,
      ],
      [
        'Start',
        'Marcel',
        [
          { path: 'a.md', change: 'added' },
          { path: 'b.md', change: 'added' },
        ],
        2,
        false,
      ],
    ]);
    const refused = await s.call<{ error: string }>('marcel', 'POST', `/mounts/${v.mount}/undo`, { commit: first });
    expect([refused.status, refused.json.error]).toEqual([409, 'first_commit']);
  });

  it('takes the changes back as unsaved changes, and only one time', async () => {
    const v = await vault(s, 'Undo');
    await v.change({ 'edit.md': '1\n', 'gone.md': 'g\n', 'old.md': 'moved\n', 'other.md': 'o\n' });
    await v.save('Start');
    await v.change({ 'edit.md': '2\n', 'gone.md': null, 'new.md': 'n\n', 'dir/old.md': { from: 'old.md' } });
    const commit = await v.save('Error');
    await v.change({ 'other.md': 'later\n' });
    await v.save('Later');
    expect(await v.undo(commit)).toMatchObject({ changed: 4, kept: [] });
    expect(await v.paths()).toEqual(['edit.md', 'gone.md', 'old.md', 'other.md']);
    expect([await v.text('edit.md'), await v.text('gone.md'), await v.text('other.md')]).toEqual([
      '1\n',
      'g\n',
      'later\n',
    ]);
    expect(await v.undo(commit)).toMatchObject({ changed: 0, kept: [] });
    expect((await git(['log', '--format=%s', 'main'], { cwd: v.remote })).stdout.toString()).toBe(
      'Later\nError\nStart\n',
    );
  });

  it('keeps later edits: it merges them, or does not change the file', async () => {
    const v = await vault(s, 'Later edits');
    const lines = (top: string, end: string) => `${top}\n2\n3\n4\n5\n6\n${end}\n`;
    await v.change({
      'merge.md': lines('1', '7'),
      'same.md': 'a\n',
      'data.csv': 'a\n',
      'removed.md': 'r\n',
      'moved.md': lines('m', 'm'),
    });
    await v.save('Start');
    await v.change({
      'merge.md': lines('error', '7'),
      'same.md': 'b\n',
      'data.csv': 'b\n',
      'removed.md': 'r2\n',
      'added.md': 'new\n',
      'to/moved.md': { from: 'moved.md' },
    });
    const commit = await v.save('Error');
    await v.change({
      'merge.md': lines('error', 'later'),
      'same.md': 'c\n',
      'data.csv': 'c\n',
      'removed.md': null,
      'added.md': 'edited\n',
      'to/moved.md': lines('m', 'edited'),
    });
    const { changed, kept } = await v.undo(commit);
    expect(changed).toBe(2);
    expect(kept.sort()).toEqual(['added.md', 'data.csv', 'removed.md', 'same.md']);
    expect(await v.text('merge.md')).toBe(lines('1', 'later'));
    expect(await v.text('moved.md')).toBe(lines('m', 'edited'));
    expect(await v.text('same.md')).toBe('c\n');
    expect(await v.paths()).toEqual(['added.md', 'data.csv', 'merge.md', 'moved.md', 'same.md']);
  });

  it('operates for a merge commit of a different Git client, against its first parent', async () => {
    const v = await vault(s, 'Merge');
    await v.change({ 'a.md': 'a\n' });
    const start = await v.save('Start');
    const side = await commitTo(v.remote, 'refs/heads/side', [['side.md', 's\n']], start);
    const main = await commitTo(v.remote, 'refs/heads/main', [['main.md', 'm\n']]);
    const tree = (await git(['merge-tree', '--write-tree', main, side], { cwd: v.remote })).stdout.toString().trim();
    const env = { GIT_AUTHOR_NAME: 'O', GIT_AUTHOR_EMAIL: 'o@x', GIT_COMMITTER_NAME: 'O', GIT_COMMITTER_EMAIL: 'o@x' };
    const args = ['commit-tree', tree, '-p', main, '-p', side, '-m', 'Merge'];
    const merge = (await git(args, { cwd: v.remote, env })).stdout.toString().trim();
    await git(['update-ref', 'refs/heads/main', merge], { cwd: v.remote });
    expect((await v.commits()).map((c) => [c.message, c.files.map((f) => f.path)])).toEqual([
      ['Merge', ['side.md']],
      ['outside', ['main.md']],
      ['Start', ['a.md']],
    ]);
    expect((await v.history('side.md')).versions.map((x) => x.message)).toEqual(['outside']);
    await v.undo(merge);
    expect(await v.paths()).toEqual(['a.md', 'main.md']);
  });
});
