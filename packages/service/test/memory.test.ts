import { decodeBlobBatch } from '@vault-collab/shared';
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

// docs/design/api.md, Many files in one request. A read must not wait while a
// different device stores a large file or pushes.
it('reads blobs of the current tree without the lock of the repo', async () => {
  const { mount } = await s.vaultWithRepo('admin', 'Unlocked');
  await s.ok('admin', 'POST', `/mounts/${mount}/changes`, {
    changes: [{ op: 'create', path: 'a.md', content: b64('a\n') }],
  });
  await s.ok('admin', 'GET', `/mounts/${mount}/tree`);
  const sha = await s.sha('admin', mount, 'a.md');
  const repoId = (await s.ok<{ repos: { id: number }[] }>('admin', 'GET', '/me')).repos.at(-1)!.id;
  const mutex = (s.parts.repos as unknown as { mutex: { run(k: string, f: () => Promise<void>): Promise<void> } })
    .mutex;
  let release = () => {};
  const held = mutex.run(String(repoId), () => new Promise<void>((r) => (release = r)));
  try {
    const read = Promise.resolve(
      s.app.request(`/mounts/${mount}/blobs?shas=${sha}`, {
        headers: { authorization: `Bearer ${s.tokens.admin}` },
      }),
    );
    const first = await Promise.race([read.then(() => 'read'), new Promise((r) => setTimeout(() => r('wait'), 2000))]);
    expect(first).toBe('read');
    const files = decodeBlobBatch(new Uint8Array(await (await read).arrayBuffer()));
    expect(new TextDecoder().decode(files.get(sha))).toBe('a\n');
  } finally {
    release();
    await held;
  }
});
