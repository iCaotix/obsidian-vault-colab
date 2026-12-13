import { expect, it } from 'vitest';
import { Mounts } from '../src/domain/mounts.ts';
import { b64, useService } from './service.ts';

const s = useService();

// Each change to the working copy makes a new head. The data that the service
// keeps for a mount must not increase with the number of its heads.
it('keeps the blob shas of a mount only for its current head', async () => {
  const { mount } = await s.vaultWithRepo('admin', 'Notes');
  const mounts = new Mounts(s.db, s.parts.repos);
  const kept = (mounts as unknown as { subtrees: Map<string, unknown> }).subtrees;
  const admin = (await s.ok<{ user: { id: number } }>('admin', 'GET', '/me')).user.id;
  const change = (name: string) =>
    s.ok('admin', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: `${name}.md`, content: b64(name) }],
    });
  for (const name of ['a', 'b', 'c', 'd']) {
    await change(name);
    const { files } = await mounts.tree(mounts.resolve(mount, admin));
    expect(kept.size).toBe(1);
    expect((await mounts.shas(mounts.resolve(mount, admin))).shas).toEqual(new Set(files.map((f) => f.sha)));
  }
  // A change after the last tree. The shas must be those of the new head, not those in the cache.
  await change('e');
  const { shas } = await mounts.shas(mounts.resolve(mount, admin));
  expect(shas).toContain(await s.sha('admin', mount, 'e.md'));
  expect(kept.size).toBe(1);
});
