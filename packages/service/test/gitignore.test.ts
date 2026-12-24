import type { IgnoredResponse, TreeResponse } from '@vault-collab/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { git } from '../src/git/exec.ts';
import { b64, useService } from './service.ts';

// The .gitignore files of a repo (docs/design/gitignore.md).

describe('the .gitignore files of a repo', () => {
  const s = useService({ people: ['marcel', 'anna'] });
  let mount = 0;
  let trip = 0;

  const change = (who: string, id: number, files: Record<string, string>) =>
    s.ok(who, 'POST', `/mounts/${id}/changes`, {
      changes: Object.entries(files).map(([path, text]) => ({ op: 'create', path, content: b64(text) })),
    });
  const rules = async (who: string, id: number) =>
    (await s.ok<TreeResponse>(who, 'GET', `/mounts/${id}/tree`)).gitignore;
  const ignored = async (who: string, id: number, ...paths: string[]) =>
    (await s.ok<IgnoredResponse>(who, 'POST', `/mounts/${id}/ignored`, { paths })).paths;

  beforeAll(async () => {
    const v = await s.vaultWithRepo('marcel', 'Ignoring');
    mount = v.mount;
    await change('marcel', mount, { 'a.md': 'a\n', 'Projects/Trip/Plan.md': 'p\n' });
    const share = await s.ok<{ id: number }>('marcel', 'POST', '/shares', {
      repo_id: v.repo.id,
      path: 'Projects/Trip',
      recipient: 'anna',
      mode: 'rw',
    });
    const own = await s.ok<{ id: number }>('anna', 'POST', '/vaults', { name: 'Anna' });
    const body = { vault_id: own.id, name: 'Trip' };
    trip = (await s.ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, body)).id;
  });

  it('have no effect while there is none', async () => {
    expect(await rules('marcel', mount)).toBeNull();
    expect(await ignored('marcel', mount, 'x.tmp')).toEqual([]);
  });

  it('apply as in Git, with exceptions, sets of characters, folders and files in subfolders', async () => {
    await change('marcel', mount, {
      '.gitignore':
        '# secrets\r\n*.tmp\r\n!keep.tmp\r\n/build/\r\nplugins/*/data.json\r\n[a-c]x.log\r\nTrip/drafts/\r\n**/Projects/Trip/old/\r\n',
      'Sub/.gitignore': '!y.tmp\nlocal/**\n.gitignore\n',
      'tracked.tmp': 't\n',
    });
    const yes = ['x.tmp', 'Deep/x.TMP', 'build/x.md', 'plugins/a/data.json', 'ax.log', 'Sub/local/d/e.md', ':idea.tmp'];
    const more = ['[x].tmp', 'ünï.tmp', 'build/.gitignore', 'Projects/Trip/old/a.md'];
    const no = ['keep.tmp', 'Sub/build/x.md', 'Sub/y.tmp', 'dx.log', 'plugins/a/b/data.json', '.gitignore'];
    expect(await ignored('marcel', mount, ...yes, ...more, ...no)).toEqual([...yes, ...more]);
    // The pattern is only for a folder with this name.
    expect(await ignored('marcel', mount, 'build')).toEqual([]);
    // A .gitignore that ignores itself still syncs, and so does a file that the repo has.
    expect(await ignored('marcel', mount, 'Sub/.gitignore', 'Other/.gitignore', 'tracked.tmp')).toEqual([]);
  });

  it('apply in a shared folder, also those above it, and tell the recipient no pattern', async () => {
    const before = await rules('anna', trip);
    expect(before).toMatch(/^[0-9a-f]{16}$/);
    expect(await ignored('anna', trip, 'x.tmp', 'old/a.md', 'Plan 2.md')).toEqual(['x.tmp', 'old/a.md']);
    // Rules of a different folder do not change the version of the share.
    await change('marcel', mount, { 'Elsewhere/.gitignore': '*\n' });
    expect(await rules('anna', trip)).toBe(before);
    await change('anna', trip, { '.gitignore': '*.bak\n' });
    expect(await rules('anna', trip)).not.toBe(before);
    expect(await ignored('anna', trip, 'x.bak')).toEqual(['x.bak']);
    expect(await ignored('marcel', mount, 'x.bak', 'Projects/Trip/x.bak')).toEqual(['Projects/Trip/x.bak']);
    expect((await s.call('anna', 'POST', `/mounts/${mount}/ignored`, { paths: ['x'] })).status).toBe(404);
  });

  it('do not let a new ignored note become live, but one that the repo has', async () => {
    await change('marcel', mount, { 'Private/has.md': 'x\n', 'Private/.gitignore': '*\n' });
    const live = (path: string) => s.call<{ error?: string }>('marcel', 'POST', `/mounts/${mount}/live`, { path });
    const refused = await live('Private/new.md');
    expect([refused.status, refused.json.error]).toEqual([409, 'ignored']);
    expect((await live('Private/has.md')).status).toBe(200);
  });

  it('accept the longest list of a request', async () => {
    const paths = Array.from({ length: 10_000 }, (_, i) => `Many/folder ${i % 50}/note ${i}.${i % 2 ? 'tmp' : 'md'}`);
    expect(await ignored('marcel', mount, ...paths)).toHaveLength(5000);
  });

  // docs/design/gitignore.md, The limits.
  describe('above a limit', () => {
    const refused = async (id: number, ...paths: string[]) => {
      const r = await s.call<{ error: string }>('marcel', 'POST', `/mounts/${id}/ignored`, { paths });
      return [r.status, r.json.error];
    };
    const tooLarge = [409, 'gitignore_too_large'];

    it('are not examined, thus no ignored file goes out because of a missing rule', async () => {
      const big = await s.vaultWithRepo('marcel', 'Big rules');
      const text = `*.tmp\n${'#'.repeat(200 * 1024)}\n`;
      await change('marcel', big.mount, { '.gitignore': text });
      expect(await ignored('marcel', big.mount, 'x.tmp')).toEqual(['x.tmp']);
      await change('marcel', big.mount, { 'Sub/.gitignore': text });
      expect(await refused(big.mount, 'x.tmp')).toEqual(tooLarge);
      const live = await s.call<{ error: string }>('marcel', 'POST', `/mounts/${big.mount}/live`, { path: 'New.md' });
      expect([live.status, live.json.error]).toEqual(tooLarge);
      // The files that the repo has continue to sync.
      expect(await rules('marcel', big.mount)).not.toBeNull();
      await change('marcel', big.mount, { 'a.md': 'a\n' });
    });

    it('are not examined if they are too many', async () => {
      const many = await s.vaultWithRepo('marcel', 'Many rules');
      const blob = await git(['hash-object', '-w', '--stdin'], { cwd: many.remote, input: '*.tmp\n' });
      const sha = blob.stdout.toString().trim();
      const env = { GIT_INDEX_FILE: `${many.remote}/many.index` };
      const entries = Array.from({ length: 1001 }, (_, i) => `100644 ${sha}\t${i}/.gitignore\n`).join('');
      await git(['update-index', '--index-info'], { cwd: many.remote, env, input: entries });
      const tree = (await git(['write-tree'], { cwd: many.remote, env })).stdout.toString().trim();
      const who = {
        GIT_AUTHOR_NAME: 'x',
        GIT_AUTHOR_EMAIL: 'x@x',
        GIT_COMMITTER_NAME: 'x',
        GIT_COMMITTER_EMAIL: 'x@x',
      };
      const commit = await git(['commit-tree', tree, '-m', 'many'], { cwd: many.remote, env: who });
      await git(['update-ref', 'refs/heads/main', commit.stdout.toString().trim()], { cwd: many.remote });
      expect(await refused(many.mount, 'x.tmp')).toEqual(tooLarge);
    });

    it('do not make a folder for each part of a long path', async () => {
      const deep = Array.from({ length: 10 }, (_, i) => `${i}/${'d/'.repeat(1000)}.gitignore`);
      expect(await refused(mount, ...deep)).toEqual(tooLarge);
    });

    it('wait for each other, thus many concurrent checks do not fill the memory', async () => {
      const body = JSON.stringify({ paths: ['x.tmp'] });
      // Without the length, the limit for the large bodies of a user applies first.
      const headers = {
        'content-type': 'application/json',
        'content-length': String(body.length),
        authorization: `Bearer ${s.tokens.marcel}`,
      };
      const check = async () => {
        const res = await s.app.request(`/mounts/${mount}/ignored`, { method: 'POST', headers, body });
        return res.status === 200 ? 'examined' : ((await res.json()) as { message: string }).message;
      };
      const answers = await Promise.all(Array.from({ length: 8 }, check));
      const taken = answers.filter((a) => a === 'examined').length;
      expect(taken).toBeGreaterThanOrEqual(2);
      expect(answers.filter((a) => a === 'too many concurrent checks')).toHaveLength(8 - taken);
      expect(await ignored('marcel', mount, 'x.tmp')).toEqual(['x.tmp']);
    });
  });
});
