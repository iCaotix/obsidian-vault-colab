import type { IgnoredResponse, TreeResponse } from '@vault-collab/shared';
import { beforeAll, describe, expect, it } from 'vitest';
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
});
