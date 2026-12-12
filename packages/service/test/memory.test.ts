import { expect, it } from 'vitest';
import { Mounts } from '../src/domain/mounts.ts';
import { b64, useService } from './service.ts';

const s = useService();

// Every change to the working copy makes a new head. What the service keeps
// of a mount must not add up over the heads it had.
it('keeps the blob shas of a mount for its current head only', async () => {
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
  // A change after the last tree: the shas are the new head's, not the cached ones.
  await change('e');
  const { shas } = await mounts.shas(mounts.resolve(mount, admin));
  expect(shas).toContain(await s.sha('admin', mount, 'e.md'));
  expect(kept.size).toBe(1);
});
