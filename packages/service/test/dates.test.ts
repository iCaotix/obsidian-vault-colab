import type { ChangeOp, MeResponse, ShareMode, TreeResponse } from '@vault-collab/shared';
import { describe, expect, it } from 'vitest';
import { commitTo } from './outside.ts';
import { b64, useService } from './service.ts';

// docs/design/working-copy.md, Dates of the files.

const day = (n: number) => Date.UTC(2020, 0, n);

describe('the date of a file', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  const dates = async (mount: number, who = 'marcel') => {
    const { files } = await s.ok<TreeResponse>(who, 'GET', `/mounts/${mount}/tree`);
    return Object.fromEntries(files.map((f) => [f.path, f.mtime]));
  };
  const send = (mount: number, ...changes: ChangeOp[]) =>
    s.ok('marcel', 'POST', `/mounts/${mount}/changes`, { changes });
  const create = (path: string, mtime?: number): ChangeOp => ({
    op: 'create',
    path,
    content: b64(`${path}\n`),
    ...(mtime === undefined ? {} : { mtime }),
  });

  it('is the time that the device sends, also after a save, a rename and a new clone', async () => {
    const { mount, repo } = await s.vaultWithRepo('marcel', 'Sent');
    await send(mount, create('a.md', day(1)), create('b.md', day(2)));
    expect(await dates(mount)).toEqual({ 'a.md': day(1), 'b.md': day(2) });
    await s.save('marcel', mount);
    await s.ok('marcel', 'POST', `/repos/${repo.id}/verify`);
    expect(await dates(mount)).toEqual({ 'a.md': day(1), 'b.md': day(2) });

    // Without a time from the device, a renamed file keeps its time.
    await send(mount, { op: 'rename', from_path: 'a.md', path: 'c.md', sha: await s.sha('marcel', mount, 'a.md') });
    expect(await dates(mount)).toEqual({ 'b.md': day(2), 'c.md': day(1) });

    const sha = await s.sha('marcel', mount, 'b.md');
    await send(mount, { op: 'update', path: 'b.md', sha, content: b64('new\n'), mtime: day(3) });
    expect((await dates(mount))['b.md']).toBe(day(3));
  });

  it('is the time of the change without a time from the device, and is never in the future', async () => {
    const { mount } = await s.vaultWithRepo('marcel', 'No time');
    const start = Date.now();
    await send(mount, create('a.md'), create('b.md', Date.now() + 1e9));
    // An incorrect time does not reject the change.
    await send(mount, create('c.md', -5), create('d.md', 1.5));
    for (const [path, date] of Object.entries(await dates(mount))) {
      expect(date, path).toBeGreaterThanOrEqual(start);
      expect(date, path).toBeLessThanOrEqual(Date.now());
    }
  });

  it('is the date of the newest commit with the file, for a change by a different Git client', async () => {
    const { mount, remote } = await s.vaultWithRepo('marcel', 'Outside');
    await send(mount, create('a.md', day(1)), create('b.md', day(2)), create('Trip/ü c.md', day(3)));
    await s.save('marcel', mount);
    await commitTo(remote, 'refs/heads/main', [['a.md', 'one\n']], undefined, day(10));
    // On an old Mac, the name is in NFD.
    const nfd = 'Trip/ü d.md'.normalize('NFD');
    await commitTo(remote, 'refs/heads/main', [[nfd, 'two\n']], undefined, day(11));
    await commitTo(remote, 'refs/heads/main', [['x.md', 'three\n']], undefined, day(12));
    const expected = {
      'a.md': day(10),
      'b.md': day(2),
      'Trip/ü c.md': day(3),
      'Trip/ü d.md': day(11),
      'x.md': day(12),
    };
    expect(await dates(mount)).toEqual(expected);

    // Without the stored dates, for example after an update of the service, all come from the commits.
    s.db.run('DELETE FROM file_dates');
    const again = await dates(mount);
    expect(again).toMatchObject({ 'a.md': day(10), 'Trip/ü d.md': day(11), 'x.md': day(12) });
    expect(again['b.md']).toBeGreaterThan(day(12));

    const sha = await s.sha('marcel', mount, 'a.md');
    await send(mount, { op: 'update', path: 'a.md', sha, content: b64('unsaved\n'), mtime: day(20) });
    expect((await dates(mount))['a.md']).toBe(day(20));
    await s.ok('marcel', 'POST', `/mounts/${mount}/revert`, { paths: ['a.md'] });
    expect((await dates(mount))['a.md']).toBe(day(10));
  });

  it('is the time of the last change for a merge that the service made', async () => {
    const { mount, remote } = await s.vaultWithRepo('marcel', 'Merge');
    await send(mount, { op: 'create', path: 'a.md', content: b64('1\n2\n3\n'), mtime: day(1) });
    await s.save('marcel', mount);
    const start = Date.now();
    const sha = await s.sha('marcel', mount, 'a.md');
    await send(mount, { op: 'update', path: 'a.md', sha, content: b64('1\n2\nhere\n'), mtime: day(2) });
    await commitTo(remote, 'refs/heads/main', [['a.md', 'there\n2\n3\n']], undefined, day(3));
    expect((await dates(mount))['a.md']).toBeGreaterThanOrEqual(start);
  });

  it('is the same for a recipient of the folder', async () => {
    const { mount, repo } = await s.vaultWithRepo('marcel', 'Shared');
    await send(mount, create('Trip/a.md', day(1)), create('b.md', day(2)));
    const mode: ShareMode = 'ro';
    const body = { repo_id: repo.id, path: 'Trip', recipient: 'anna', mode };
    const share = await s.ok<{ id: number }>('marcel', 'POST', '/shares', body);
    const { vault } = await s.vaultWithRepo('anna', 'Anna');
    await s.ok('anna', 'POST', `/shares/${share.id}/mounts`, { vault_id: vault.id, name: 'Trip' });
    const me = await s.ok<MeResponse>('anna', 'GET', '/me');
    const { id } = me.vaults.flatMap((v) => v.mounts).find((m) => m.kind === 'share')!;
    expect(await dates(id, 'anna')).toEqual({ 'a.md': day(1) });
  });
});
