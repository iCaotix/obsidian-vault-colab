import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { stripVTControlCharacters } from 'node:util';
import {
  decodeBlobBatch,
  LIMITS,
  type MeResponse,
  type OwnedShareInfo,
  type RepoInfo,
  type SessionInfo,
  type TreeResponse,
  type VaultInfo,
} from '@vault-collab/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp, MAX_COMMIT_BODY_BYTES } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { Db, MIGRATIONS } from '../src/db.ts';
import { git } from '../src/git/exec.ts';
import { BareRepo } from '../src/git/repo.ts';
import { decryptSecret } from '../src/security.ts';
import { b64, gitSha, passwordOf, type Service, useService } from './service.ts';

async function branchFile(remote: string, path: string): Promise<string | null> {
  try {
    return (await git(['show', `main:${path}`], { cwd: remote })).stdout.toString();
  } catch {
    return null;
  }
}

/** Replaces the main branch of the remote with a different commit, as a force push does. */
async function rewriteRemote(remote: string, files: Record<string, string>): Promise<string> {
  let listing = '';
  for (const [path, text] of Object.entries(files)) {
    const blob = (await git(['hash-object', '-w', '--stdin'], { cwd: remote, input: text })).stdout.toString().trim();
    listing += `100644 blob ${blob}\t${path}\n`;
  }
  const tree = (await git(['mktree'], { cwd: remote, input: listing })).stdout.toString().trim();
  const who = { GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' };
  const commit = (await git(['commit-tree', tree, '-m', 'rewritten'], { cwd: remote, env: who })).stdout
    .toString()
    .trim();
  await git(['update-ref', 'refs/heads/main', commit], { cwd: remote });
  return commit;
}

interface TwoVaults {
  marcelRoot: number;
  marcelRemote: string;
  annaRoot: number;
}

/**
 * The vault Personal of Marcel has a repo that contains
 * Projects/Trip/Packing.md and a private Inbox.md, and all is saved. The vault
 * Travel of Anna contains the synced file Ideas/List.md.
 */
async function twoVaults(s: Service): Promise<TwoVaults> {
  const marcel = await s.vaultWithRepo('marcel', 'Personal');
  await s.ok('marcel', 'POST', `/mounts/${marcel.mount}/changes`, {
    changes: [
      { op: 'create', path: 'Projects/Trip/Packing.md', content: b64('- tent\n') },
      { op: 'create', path: 'Inbox.md', content: b64('private\n') },
      { op: 'create', path: '.obsidian/app.json', content: b64('{}\n') },
    ],
  });
  await s.save('marcel', marcel.mount);
  const anna = await s.vaultWithRepo('anna', 'Travel');
  await s.ok('anna', 'POST', `/mounts/${anna.mount}/changes`, {
    changes: [{ op: 'create', path: 'Ideas/List.md', content: b64('ideas\n') }],
  });
  return { marcelRoot: marcel.mount, marcelRemote: marcel.remote, annaRoot: anna.mount };
}

describe('accounts', () => {
  const s = useService();
  const invite = async () => (await s.ok<{ token: string }>('admin', 'POST', '/invites')).token;
  const login = async (username: string, password: string) => {
    s.tokens[username] = (
      await s.ok<{ token: string }>(null, 'POST', '/login', {
        username,
        password,
        device_name: 'test',
      })
    ).token;
  };

  it('registers users only with a valid invite that is not used', async () => {
    const marcelInvite = await invite();
    await s.ok(null, 'POST', '/register', {
      invite: marcelInvite,
      username: 'marcel',
      password: passwordOf('marcel'),
      author_name: 'Marcel',
    });
    const reuse = await s.call(null, 'POST', '/register', {
      invite: marcelInvite,
      username: 'mallory',
      password: 'mallory-password',
      author_name: 'M',
    });
    expect(reuse.status).toBe(403);

    await s.ok(null, 'POST', '/register', {
      invite: await invite(),
      username: 'anna',
      password: passwordOf('anna'),
      author_name: 'Anna',
    });
    await login('marcel', passwordOf('marcel'));
    await login('anna', passwordOf('anna'));

    expect((await s.call('anna', 'POST', '/invites')).status).toBe(403);
    expect((await s.call(null, 'GET', '/me')).status).toBe(401);
    expect(
      (await s.call(null, 'POST', '/login', { username: 'anna', password: 'nope-nope-nope', device_name: 'x' })).status,
    ).toBe(401);

    const me = await s.ok<MeResponse>('anna', 'GET', '/me');
    expect(me.user.author_email).toBe('anna@users.noreply.collab.example');
  });

  it('lists the users with whom a user can share: the other active accounts here, without their email addresses', async () => {
    const at = new Date().toISOString();
    s.db.run(
      `INSERT INTO users (username, password_hash, author_name, author_email, state, created_at)
       VALUES ('gone', 'x', 'Gone', 'g@x', 'disabled', ?)`,
      at,
    );
    expect(await s.ok('anna', 'GET', '/users')).toEqual([
      { address: 'admin', author_name: 'Admin' },
      { address: 'marcel', author_name: 'Marcel' },
    ]);
    expect((await s.call(null, 'GET', '/users')).status).toBe(401);
  });
});

describe('repos, vaults and root mounts', () => {
  const s = useService({ people: ['marcel', 'anna'] });
  let marcelRoot: number;

  it('connects and verifies repos and syncs a root mount', async () => {
    const marcelRemote = await s.newRemote('marcel');
    const repo = await s.ok<RepoInfo>('marcel', 'POST', '/repos', { url: marcelRemote, auth_kind: 'none' });
    expect(repo.state).toBe('unverified');
    expect((await s.ok<RepoInfo>('marcel', 'POST', `/repos/${repo.id}/verify`)).state).toBe('ok');

    const vault = await s.ok<VaultInfo>('marcel', 'POST', '/vaults', { name: 'Personal' });
    const withRoot = await s.ok<VaultInfo>('marcel', 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id });
    marcelRoot = withRoot.mounts[0]!.id;

    expect(await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${marcelRoot}/tree`)).toEqual({
      head: null,
      files: [],
      unsaved: [],
      ignore: '',
    });
    const { head } = await s.ok<{ head: string }>('marcel', 'POST', `/mounts/${marcelRoot}/changes`, {
      changes: [
        { op: 'create', path: 'Projects/Trip/Packing.md', content: b64('- tent\n') },
        { op: 'create', path: 'Inbox.md', content: b64('private\n') },
        { op: 'create', path: '.obsidian/app.json', content: b64('{}\n') },
      ],
    });
    const tree = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${marcelRoot}/tree`);
    expect(tree.head).toBe(head);
    expect(tree.files.map((f) => f.path).sort()).toEqual([
      '.obsidian/app.json',
      'Inbox.md',
      'Projects/Trip/Packing.md',
    ]);
    // The files are synced but not saved. They are not on the branch.
    expect(tree.unsaved!.sort()).toEqual(['.obsidian/app.json', 'Inbox.md', 'Projects/Trip/Packing.md']);
    expect(await branchFile(marcelRemote, 'Inbox.md')).toBeNull();
    const saved = await s.save('marcel', marcelRoot);
    expect(saved.saved).toBe(3);
    expect(await branchFile(marcelRemote, 'Inbox.md')).toBe('private\n');
    expect(
      (await git(['log', '-1', '--format=%an|%cn|%s', 'main'], { cwd: marcelRemote })).stdout.toString().trim(),
    ).toBe('Marcel|Vault Collab|Initial import');
    expect((await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${marcelRoot}/tree`)).unsaved).toEqual([]);
    expect(await s.save('marcel', marcelRoot)).toMatchObject({ saved: 0, commit: null });

    const annaRepo = await s.ok<RepoInfo>('anna', 'POST', '/repos', {
      url: await s.newRemote('anna'),
      auth_kind: 'none',
    });
    await s.ok('anna', 'POST', `/repos/${annaRepo.id}/verify`);
    const travel = await s.ok<VaultInfo>('anna', 'POST', '/vaults', { name: 'Travel' });
    const annaRoot = (await s.ok<VaultInfo>('anna', 'PUT', `/vaults/${travel.id}/root`, { repo_id: annaRepo.id }))
      .mounts[0]!.id;
    await s.ok('anna', 'POST', `/mounts/${annaRoot}/changes`, {
      changes: [{ op: 'create', path: 'Ideas/List.md', content: b64('ideas\n') }],
    });

    // Anna has no access to the repo or the mount of Marcel.
    expect((await s.call('anna', 'GET', `/mounts/${marcelRoot}/tree`)).status).toBe(404);
    expect((await s.call('anna', 'POST', `/repos/${repo.id}/verify`)).status).toBe(404);
    expect((await s.call('anna', 'PUT', `/vaults/${travel.id}/root`, { repo_id: repo.id })).status).toBe(404);
  });

  it('uses names that look like pathspecs to git as file names', async () => {
    const commit = (changes: unknown[]) => s.ok('marcel', 'POST', `/mounts/${marcelRoot}/changes`, { changes });
    const names = [':magic.md', 'Notes/[draft] *idea?.md'];
    await commit(names.map((path) => ({ op: 'create', path, content: b64('one\n') })));
    // An update must find the sha of the file at this exact path. If not, there is always a conflict.
    await commit(
      await Promise.all(
        names.map(async (path) => ({
          op: 'update',
          path,
          sha: await s.sha('marcel', marcelRoot, path),
          content: b64('two\n'),
        })),
      ),
    );
    await commit(
      await Promise.all(
        names.map(async (path) => ({ op: 'delete', path, sha: await s.sha('marcel', marcelRoot, path) })),
      ),
    );
    const tree = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${marcelRoot}/tree`);
    expect(tree.files.filter((f) => names.includes(f.path))).toEqual([]);
  });
});

describe('shares', () => {
  const s = useService({ people: ['marcel', 'anna'] });
  let marcelRoot: number;
  let marcelRemote: string;
  let annaRoot: number;
  let shareId: number;
  let annaTrip: number;
  beforeAll(async () => {
    ({ marcelRoot, marcelRemote, annaRoot } = await twoVaults(s));
  });

  it('offers a folder, and the recipient does not see its path', async () => {
    const repoId = (await s.ok<MeResponse>('marcel', 'GET', '/me')).repos[0]!.id;
    expect(
      (await s.call('marcel', 'POST', '/shares', { repo_id: repoId, path: '', recipient: 'anna', mode: 'rw' })).status,
    ).toBe(400);
    expect(
      (await s.call('marcel', 'POST', '/shares', { repo_id: repoId, path: 'Nope', recipient: 'anna', mode: 'rw' }))
        .status,
    ).toBe(404);

    const share = await s.ok<OwnedShareInfo>('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Projects/Trip',
      recipient: 'anna',
      mode: 'rw',
    });
    shareId = share.id;
    expect(share.path).toBe('Projects/Trip/');

    const nested = await s.call('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Projects',
      recipient: 'admin',
      mode: 'ro',
    });
    expect(nested.status).toBe(409);

    const offered = (await s.ok<MeResponse>('anna', 'GET', '/me')).shares_offered;
    expect(offered).toEqual([{ id: shareId, shared_by: 'marcel', folder_name: 'Trip', mode: 'rw', state: 'offered' }]);
    expect(JSON.stringify(offered)).not.toContain('Projects');
  });

  it('mounts it with a name that is not in use', async () => {
    const travel = (await s.ok<MeResponse>('anna', 'GET', '/me')).vaults[0]!;
    const clash = await s.call('anna', 'POST', `/shares/${shareId}/mounts`, { vault_id: travel.id, name: 'ideas' });
    expect(clash.status).toBe(409);
    for (const name of ['.obsidian', '.trash', 'a/b']) {
      const bad = await s.call('anna', 'POST', `/shares/${shareId}/mounts`, { vault_id: travel.id, name });
      expect(bad.status, name).toBe(400);
    }
    const mount = await s.ok<{ id: number }>('anna', 'POST', `/shares/${shareId}/mounts`, {
      vault_id: travel.id,
      name: 'Trip',
    });
    annaTrip = mount.id;
    // Only one time in each vault, because a second folder with the same files syncs against the first one.
    const again = await s.call<{ error: string }>('anna', 'POST', `/shares/${shareId}/mounts`, {
      vault_id: travel.id,
      name: 'Trip again',
    });
    expect([again.status, again.json.error]).toEqual([409, 'already_mounted']);
    const mounts = (await s.ok<MeResponse>('anna', 'GET', '/me')).vaults[0]!.mounts;
    expect(mounts.find((m) => m.id === annaTrip)?.share_id).toBe(shareId);

    const tree = await s.ok<TreeResponse>('anna', 'GET', `/mounts/${annaTrip}/tree`);
    expect(tree.files.map((f) => f.path)).toEqual(['Packing.md']);
    expect((await s.call('anna', 'PATCH', `/mounts/${annaTrip}`, { name: '.obsidian' })).status).toBe(400);

    // The root mount rejects writes into the folder of the share mount.
    const intoMount = await s.call('anna', 'POST', `/mounts/${annaRoot}/changes`, {
      changes: [{ op: 'create', path: 'Trip/x.md', content: b64('x\n') }],
    });
    expect(intoMount.status).toBe(400);
  });

  it('gives only blobs that are in the mount', async () => {
    const packing = await s.sha('anna', annaTrip, 'Packing.md');
    const blob = await s.app.request(`/mounts/${annaTrip}/blob/${packing}`, {
      headers: { authorization: `Bearer ${s.tokens.anna}` },
    });
    expect(await blob.text()).toBe('- tent\n');

    const inbox = await s.sha('marcel', marcelRoot, 'Inbox.md');
    expect((await s.call('anna', 'GET', `/mounts/${annaTrip}/blob/${inbox}`)).status).toBe(404);
  });

  it('gives many files in one request, only those of the mount and up to the inline limit', async () => {
    const packing = await s.sha('anna', annaTrip, 'Packing.md');
    const inbox = await s.sha('marcel', marcelRoot, 'Inbox.md');
    const big = Buffer.alloc(LIMITS.maxInlineBytes + 1, 7);
    const pieceSha = gitSha(big);
    const upload = await s.app.request(`/mounts/${marcelRoot}/blobs/${pieceSha}?size=${big.length}&offset=0`, {
      method: 'POST',
      headers: { authorization: `Bearer ${s.tokens.marcel}`, 'content-type': 'application/octet-stream' },
      body: big,
    });
    expect(upload.status).toBe(201);
    await s.ok('marcel', 'POST', `/mounts/${marcelRoot}/changes`, {
      changes: [{ op: 'create', path: 'Projects/Trip/big.bin', blob: pieceSha }],
    });
    const get = (who: string, mount: number, shas: string[]) =>
      s.app.request(`/mounts/${mount}/blobs?shas=${shas.join(',')}`, {
        headers: { authorization: `Bearer ${s.tokens[who]}` },
      });
    const res = await get('anna', annaTrip, [packing, inbox, pieceSha, packing]);
    expect(res.status).toBe(200);
    const files = decodeBlobBatch(new Uint8Array(await res.arrayBuffer()));
    expect([...files.keys()]).toEqual([packing]);
    expect(new TextDecoder().decode(files.get(packing))).toBe('- tent\n');

    const tooMany = Array.from({ length: LIMITS.maxBatchFiles + 1 }, () => packing);
    expect((await get('anna', annaTrip, tooMany)).status).toBe(400);
    expect((await get('anna', annaTrip, ['not-a-sha'])).status).toBe(400);
    const big2 = await s.sha('marcel', marcelRoot, 'Projects/Trip/big.bin');
    await s.ok('marcel', 'POST', `/mounts/${marcelRoot}/changes`, {
      changes: [{ op: 'delete', path: 'Projects/Trip/big.bin', sha: big2 }],
    });
  });

  it('saves the edit of the recipient to the repo of the owner, with the recipient as the author', async () => {
    const before = await s.sha('anna', annaTrip, 'Packing.md');
    await s.ok('anna', 'POST', `/mounts/${annaTrip}/changes`, {
      changes: [
        { op: 'update', path: 'Packing.md', sha: before, content: b64('- tent\n- stove\n') },
        { op: 'create', path: 'Route.md', content: b64('north, then along the coast\n') },
      ],
    });
    // The owner sees it before a save. The owner also changes a file in the folder and a file outside it.
    const marcelTree = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${marcelRoot}/tree`);
    expect(marcelTree.files.map((f) => f.path)).toContain('Projects/Trip/Route.md');
    expect(marcelTree.unsaved).toContain('Projects/Trip/Route.md');
    await s.ok('marcel', 'POST', `/mounts/${marcelRoot}/changes`, {
      changes: [
        { op: 'update', path: 'Inbox.md', sha: await s.sha('marcel', marcelRoot, 'Inbox.md'), content: b64('mine\n') },
        {
          op: 'update',
          path: 'Projects/Trip/Packing.md',
          sha: await s.sha('marcel', marcelRoot, 'Projects/Trip/Packing.md'),
          content: b64('- tent\n- stove\n- map\n'),
        },
      ],
    });
    expect((await s.ok<TreeResponse>('anna', 'GET', `/mounts/${annaTrip}/tree`)).unsaved!.sort()).toEqual([
      'Packing.md',
      'Route.md',
    ]);

    // The save by Anna includes the folder, also the edit by Marcel in it, and nothing outside it.
    expect(await s.save('anna', annaTrip)).toMatchObject({ saved: 2 });
    const log = (await git(['log', '-1', '--format=%an <%ae>|%cn <%ce>|%B', 'main'], { cwd: marcelRemote })).stdout
      .toString()
      .trim();
    expect(log).toBe(
      'Anna <anna@users.noreply.collab.example>|Vault Collab <noreply@collab.example>|anna: saved 2 files via Vault Collab\n\n' +
        'Co-authored-by: Marcel <marcel@users.noreply.collab.example>',
    );
    expect(await branchFile(marcelRemote, 'Projects/Trip/Packing.md')).toBe('- tent\n- stove\n- map\n');
    expect(await branchFile(marcelRemote, 'Inbox.md')).toBe('private\n');
    expect((await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${marcelRoot}/tree`)).unsaved).toEqual(['Inbox.md']);
    expect(await s.save('marcel', marcelRoot)).toMatchObject({ saved: 1 });
    expect((await git(['log', '-1', '--format=%an|%s', 'main'], { cwd: marcelRemote })).stdout.toString().trim()).toBe(
      'Marcel|marcel: saved 1 file via Vault Collab',
    );

    // The old sha is out of date.
    const stale = await s.call<{ error: string; paths: string[] }>('anna', 'POST', `/mounts/${annaTrip}/changes`, {
      changes: [{ op: 'update', path: 'Packing.md', sha: before, content: b64('lost\n') }],
    });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ error: 'conflict', paths: ['Packing.md'] });
  });

  it('gives the recipient no access outside the shared folder', async () => {
    for (const path of ['../Inbox.md', '../../Inbox.md', '/Inbox.md', '.git/config']) {
      const r = await s.call('anna', 'POST', `/mounts/${annaTrip}/changes`, {
        changes: [{ op: 'create', path, content: b64('x\n') }],
      });
      expect(r.status, path).toBe(400);
    }
  });

  it('does not let the recipient delete the last file', async () => {
    const tree = await s.ok<TreeResponse>('anna', 'GET', `/mounts/${annaTrip}/tree`);
    const r = await s.call<{ error: string }>('anna', 'POST', `/mounts/${annaTrip}/changes`, {
      changes: tree.files.map((f) => ({ op: 'delete', path: f.path, sha: f.sha })),
    });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe('would_empty_share');
  });

  it('pauses a share after the owner removed its folder, and continues when the folder is there again', async () => {
    const owner = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${marcelRoot}/tree`);
    const trip = owner.files.filter((f) => f.path.startsWith('Projects/Trip/'));
    expect(trip.length).toBeGreaterThan(0);
    const contents = new Map<string, string>();
    for (const f of trip) {
      const res = await s.app.request(`/mounts/${marcelRoot}/blob/${f.sha}`, {
        headers: { authorization: `Bearer ${s.tokens.marcel}` },
      });
      contents.set(f.path, await res.text());
    }
    await s.ok('marcel', 'POST', `/mounts/${marcelRoot}/changes`, {
      changes: trip.map((f) => ({ op: 'delete', path: f.path, sha: f.sha })),
    });

    // The commit of the owner already changed its state. The recipient does not get an empty tree.
    expect((await s.ok<MeResponse>('marcel', 'GET', '/me')).shares_owned[0]!.state).toBe('broken');
    const paused = await s.call<{ error: string }>('anna', 'GET', `/mounts/${annaTrip}/tree`);
    expect(paused.status).toBe(409);
    expect(paused.json.error).toBe('share_broken');
    const mount = (await s.ok<MeResponse>('anna', 'GET', '/me')).vaults[0]!.mounts.find((m) => m.id === annaTrip);
    expect(mount?.state).toBe('broken');

    await s.ok('marcel', 'POST', `/mounts/${marcelRoot}/changes`, {
      changes: [...contents].map(([path, text]) => ({ op: 'create', path, content: b64(text) })),
    });
    expect((await s.ok<MeResponse>('marcel', 'GET', '/me')).shares_owned[0]!.state).toBe('active');
    const back = await s.ok<TreeResponse>('anna', 'GET', `/mounts/${annaTrip}/tree`);
    expect(back.files.map((f) => f.path).sort()).toEqual(['Packing.md', 'Route.md']);
  });

  it('prevents the storage of all answers in a cache, also of errors', async () => {
    const tree = await s.ok<TreeResponse>('anna', 'GET', `/mounts/${annaTrip}/tree`);
    const answers = [
      await s.app.request('/healthz'),
      await s.app.request('/me'),
      await s.app.request('/me', { headers: { authorization: `Bearer ${s.tokens.anna}` } }),
      await s.app.request(`/mounts/${annaTrip}/blob/${tree.files[0]!.sha}`, {
        headers: { authorization: `Bearer ${s.tokens.anna}` },
      }),
      await s.app.request('/mounts/999999/tree', { headers: { authorization: `Bearer ${s.tokens.anna}` } }),
    ];
    expect(answers.map((r) => r.status)).toEqual([200, 401, 200, 200, 404]);
    expect(answers.map((r) => r.headers.get('cache-control'))).toEqual(Array(5).fill('no-store'));
  });

  it('applies read-only access and the end of a share', async () => {
    await s.ok('marcel', 'PATCH', `/shares/${shareId}`, { mode: 'ro' });
    const route = await s.sha('anna', annaTrip, 'Route.md');
    const ro = await s.call('anna', 'POST', `/mounts/${annaTrip}/changes`, {
      changes: [{ op: 'delete', path: 'Route.md', sha: route }],
    });
    expect(ro.status).toBe(403);

    await s.ok('marcel', 'DELETE', `/shares/${shareId}`);
    const gone = await s.call<{ error: string }>('anna', 'GET', `/mounts/${annaTrip}/tree`);
    expect(gone.status).toBe(410);
    expect(gone.json.error).toBe('mount_gone');
    // Without cache headers, Obsidian uses a 410 again for each later mount with this id.
    const raw = await s.app.request(`/mounts/${annaTrip}/tree`, {
      headers: { authorization: `Bearer ${s.tokens.anna}` },
    });
    expect([raw.status, raw.headers.get('cache-control')]).toEqual([410, 'no-store']);
    const mount = (await s.ok<MeResponse>('anna', 'GET', '/me')).vaults[0]!.mounts.find((m) => m.id === annaTrip);
    expect(mount?.state).toBe('revoked');
  });
});

describe('history rewritten on the host', () => {
  const s = useService({ people: ['marcel'] });

  it('goes into a note at the next tree read or save, with the new head, and unsaved files stay', async () => {
    const { remote, repo, mount } = await s.vaultWithRepo('marcel', 'Rewritten');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'a.md', content: b64('a\n') }],
    });
    const { commit: first } = await s.save('marcel', mount);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'unsaved.md', content: b64('u\n') }],
    });
    const detail = async () =>
      (await s.ok<MeResponse>('marcel', 'GET', '/me')).repos.find((r) => r.id === repo.id)!.state_detail;
    expect(await detail()).toBeNull();

    // A tree read finds the new history. The saved file follows the branch, and the unsaved file stays.
    const second = await rewriteRemote(remote, { 'b.md': 'b\n' });
    const tree = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(tree.files.map((f) => f.path)).toEqual(['b.md', 'unsaved.md']);
    expect(tree.unsaved).toEqual(['unsaved.md']);
    expect(await detail()).toMatch(
      new RegExp(
        `^history rewritten .*${first!.slice(0, 12)} is not in .*${second.slice(0, 12)}. ` +
          `The new history does not contain 1 file. All devices deleted: a.md. You can find the deleted files in commit ${first!.slice(0, 12)}$`,
      ),
    );

    // A save finds the new history, and uses the new head as its base.
    const third = await rewriteRemote(remote, { 'c.md': 'c\n' });
    const saved = await s.save('marcel', mount);
    expect(await detail()).toMatch(
      new RegExp(
        `${second.slice(0, 12)} is not in .*${third.slice(0, 12)}. The new history does not contain 1 file. .*: b\\.md\\.`,
      ),
    );
    expect((await git(['rev-parse', `${saved.commit}^`], { cwd: remote })).stdout.toString().trim()).toBe(third);
    expect(await branchFile(remote, 'unsaved.md')).toBe('u\n');
    expect(await branchFile(remote, 'c.md')).toBe('c\n');
  });
});

describe('branch deleted on the host', () => {
  const s = useService({ people: ['marcel'] });

  it('continues to sync with the working copy, and pauses saves until the branch is there again', async () => {
    const { remote, mount } = await s.vaultWithRepo('marcel', 'Branchless');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'a.md', content: b64('a\n') }],
    });
    const { commit: head } = await s.save('marcel', mount);

    await git(['update-ref', '-d', 'refs/heads/main'], { cwd: remote });
    // The tree is never empty, because the working copy does not change.
    const read = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(read.files.map((f) => f.path)).toEqual(['a.md']);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'b.md', content: b64('b\n') }],
    });
    const paused = await s.call<{ error: string }>('marcel', 'POST', `/mounts/${mount}/save`);
    expect(paused.status).toBe(409);
    expect(paused.json.error).toBe('branch_missing');
    expect((await git(['for-each-ref', 'refs/heads'], { cwd: remote })).stdout.toString()).toBe('');

    await git(['update-ref', 'refs/heads/main', head!], { cwd: remote });
    const back = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(back.files.map((f) => f.path)).toEqual(['a.md', 'b.md']);
    expect(back.unsaved).toEqual(['b.md']);
    expect(await s.save('marcel', mount)).toMatchObject({ saved: 1 });
    expect(await branchFile(remote, 'b.md')).toBe('b\n');
  });
});

describe('blob reads', () => {
  const s = useService({ people: ['marcel'] });

  it('list the tree one time for each head, not one time for each blob', async () => {
    const { mount } = await s.vaultWithRepo('marcel', 'Many');
    for (let batch = 0; batch < 3; batch++) {
      const changes = Array.from({ length: 40 }, (_, i) => ({
        op: 'create',
        path: `n/${batch}-${i}.md`,
        content: b64(`note ${batch}-${i}\n`),
      }));
      await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, { changes });
    }
    const tree = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(tree.files).toHaveLength(120);

    const listTree = vi.spyOn(BareRepo.prototype, 'listTree');
    try {
      for (const f of tree.files) {
        const res = await s.app.request(`/mounts/${mount}/blob/${f.sha}`, {
          headers: { authorization: `Bearer ${s.tokens.marcel}` },
        });
        expect(res.status).toBe(200);
        await res.arrayBuffer();
      }
      expect(listTree).not.toHaveBeenCalled();
    } finally {
      listTree.mockRestore();
    }
  });
});

describe('rate limits', () => {
  const s = useService({ people: ['marcel'] });
  let marcelRoot: number;
  beforeAll(async () => {
    marcelRoot = (await s.vaultWithRepo('marcel', 'Personal')).mount;
  });

  const limited = () =>
    createApp(s.db, { ...s.config, trustProxy: true, rateLimits: { commitsPerMinute: 2, loginsPerMinute: 3 } }).app;
  const post = (a: ReturnType<typeof limited>, path: string, body: unknown, headers: Record<string, string> = {}) =>
    a.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  it('limits the login attempts for each client address and for each username', async () => {
    const a = limited();
    const attempt = (from: string, username = 'marcel') =>
      post(
        a,
        '/login',
        { username, password: 'wrong-password', device_name: 'x' },
        { 'x-forwarded-for': `10.0.0.9, ${from}` },
      );
    for (let i = 0; i < 3; i++) expect((await attempt('192.0.2.1', `nobody${i}`)).status).toBe(401);
    const blocked = await attempt('192.0.2.1', 'someone');
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await blocked.json()).toMatchObject({ error: 'rate_limited' });

    // Other addresses have access until the limit of one username is reached.
    for (let i = 0; i < 3; i++) expect((await attempt(`198.51.100.${i}`)).status).toBe(401);
    expect((await attempt('198.51.100.200')).status).toBe(429);
  });

  it('limits the commits of each user', async () => {
    const a = limited();
    const commit = (path: string) =>
      post(
        a,
        `/mounts/${marcelRoot}/changes`,
        { changes: [{ op: 'create', path, content: b64('x\n') }] },
        { authorization: `Bearer ${s.tokens.marcel}` },
      );
    expect((await commit('Limited/1.md')).status).toBe(200);
    expect((await commit('Limited/2.md')).status).toBe(200);
    expect((await commit('Limited/3.md')).status).toBe(429);
    // Reads have their own limit.
    const tree = await a.request(`/mounts/${marcelRoot}/tree`, {
      headers: { authorization: `Bearer ${s.tokens.marcel}` },
    });
    expect(tree.status).toBe(200);
  });
});

describe('a repo that moved to a different host', () => {
  const s = useService({ people: ['marcel'] });

  it('asks before it accepts a different history, and rejects an empty repo', async () => {
    const { repo, mount } = await s.vaultWithRepo('marcel', 'Moving');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'a.md', content: b64('a\n') }],
    });
    await s.save('marcel', mount);
    const moveTo = async (url: string) => s.ok('marcel', 'PATCH', `/repos/${repo.id}`, { url });

    // An empty repo: an owner cannot accept it.
    await moveTo(await s.newRemote('moving-empty'));
    const empty = await s.call<{ error: string }>('marcel', 'POST', `/repos/${repo.id}/verify`, {
      accept_history: true,
    });
    expect(empty.status).toBe(409);
    expect(empty.json.error).toBe('history_missing');

    // A different history: the service rejects it, and nothing syncs until an owner accepts it.
    const other = await s.newRemote('moving-other');
    await rewriteRemote(other, { 'b.md': 'b\n' });
    await moveTo(other);
    const mismatch = await s.call<{ error: string }>('marcel', 'POST', `/repos/${repo.id}/verify`);
    expect(mismatch.json.error).toBe('history_mismatch');
    expect((await s.call<{ error: string }>('marcel', 'GET', `/mounts/${mount}/tree`)).json.error).toBe(
      'repo_unverified',
    );
    const taken = await s.ok<RepoInfo>('marcel', 'POST', `/repos/${repo.id}/verify`, { accept_history: true });
    expect(taken.state).toBe('ok');
    expect(taken.state_detail).toMatch(/^history replaced/);
    expect((await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`)).files.map((f) => f.path)).toEqual([
      'b.md',
    ]);

    // A correct move, with the history on the new host: there is no question.
    const mirror = await s.newRemote('moving-mirror');
    const current = (await git(['rev-parse', 'main'], { cwd: other })).stdout.toString().trim();
    await git(['push', '--quiet', mirror, 'main'], { cwd: other });
    await moveTo(mirror);
    expect((await s.ok<RepoInfo>('marcel', 'POST', `/repos/${repo.id}/verify`)).state).toBe('ok');
    expect((await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`)).files.map((f) => f.path)).toEqual([
      'b.md',
    ]);
    expect((await git(['rev-parse', 'main'], { cwd: mirror })).stdout.toString().trim()).toBe(current);
  });
});

describe('sessions', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  it('lists the devices of the user and ends one of them, never a device of a different user', async () => {
    const phone = await s.ok<{ token: string }>(null, 'POST', '/login', {
      username: 'anna',
      password: passwordOf('anna'),
      device_name: 'Anna’s phone',
    });
    s.tokens.annaPhone = phone.token;
    const list = await s.ok<SessionInfo[]>('anna', 'GET', '/sessions');
    expect(list.map((s) => [s.device_name, s.current]).sort()).toEqual([
      ['Anna’s phone', false],
      ['test', true],
    ]);
    const id = list.find((s) => s.device_name === 'Anna’s phone')!.id;
    expect((await s.call('marcel', 'DELETE', `/sessions/${id}`)).status).toBe(404);
    expect((await s.call('annaPhone', 'GET', '/me')).status).toBe(200);

    await s.ok('anna', 'DELETE', `/sessions/${id}`);
    expect((await s.call('annaPhone', 'GET', '/me')).status).toBe(401);
    expect((await s.ok<SessionInfo[]>('anna', 'GET', '/sessions')).map((s) => s.device_name)).toEqual(['test']);
  });

  it('ends all the other sessions of the account when the password changes', async () => {
    const lost = await s.ok<{ token: string }>(null, 'POST', '/login', {
      username: 'anna',
      password: passwordOf('anna'),
      device_name: 'Anna’s lost phone',
    });
    s.tokens.annaLost = lost.token;
    const change = (current: string, next: string) =>
      s.call('anna', 'PATCH', '/me', { password: { current, new: next } });
    expect((await change('wrong-password', 'anna-password-new')).status).toBe(403);
    expect((await s.call('annaLost', 'GET', '/me')).status).toBe(200);

    expect((await change(passwordOf('anna'), 'anna-password-new')).status).toBe(200);
    expect((await s.call('annaLost', 'GET', '/me')).status).toBe(401);
    expect((await s.ok<SessionInfo[]>('anna', 'GET', '/sessions')).map((s) => s.device_name)).toEqual(['test']);
    expect((await change('anna-password-new', passwordOf('anna'))).status).toBe(200);
  });

  it('gives an id to the current sessions when the schema changes to version 2', async () => {
    const file = join(s.root, 'v1.sqlite');
    const v1 = new DatabaseSync(file);
    v1.exec('CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1);');
    v1.exec(`CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER, device_name TEXT,
      created_at TEXT, last_used_at TEXT, expires_at TEXT); PRAGMA user_version = 1;`);
    v1.exec("INSERT INTO sessions VALUES ('h1', 1, 'laptop', 'a', 'a', 'z'), ('h2', 1, 'phone', 'b', 'b', 'z')");
    v1.close();
    // The migration is examined on its own, without those after it.
    const migrated = new Db(file, 2);
    expect(migrated.all('SELECT id, token_hash, device_name FROM sessions ORDER BY id')).toEqual([
      { id: 1, token_hash: 'h1', device_name: 'laptop' },
      { id: 2, token_hash: 'h2', device_name: 'phone' },
    ]);
    migrated.close();
  });

  it('keeps all the rows when the schema changes to version 5, and after that never uses an id two times', async () => {
    const file = join(s.root, 'v4.sqlite');
    const v4 = new Db(file, 4);
    v4.raw.exec(`
      INSERT INTO users (id, username, password_hash, author_name, author_email, created_at)
        VALUES (1, 'marcel', 'h', 'M', 'm@x', 't'), (2, 'anna', 'h', 'A', 'a@x', 't');
      INSERT INTO invites (id, token_hash, created_by, created_at, expires_at) VALUES (1, 'i', 1, 't', 'z');
      INSERT INTO sessions (token_hash, user_id, device_name, created_at, last_used_at, expires_at)
        VALUES ('s1', 2, 'phone', 't', 't', 'z');
      INSERT INTO repos (id, url, branch, auth_kind, created_at) VALUES (1, '/r', 'main', 'none', 't');
      INSERT INTO repo_owners (repo_id, user_id) VALUES (1, 1);
      INSERT INTO vaults (id, user_id, name) VALUES (1, 1, 'Personal'), (2, 2, 'Travel');
      INSERT INTO shares (id, repo_id, path, created_by, recipient_id, mode, state, created_at)
        VALUES (1, 1, 'Trip/', 1, 2, 'rw', 'active', 't');
      INSERT INTO mounts (id, vault_id, kind, repo_id) VALUES (1, 1, 'root', 1);
      INSERT INTO mounts (id, vault_id, kind, share_id, name) VALUES (2, 2, 'share', 1, 'Trip');
      INSERT INTO live_documents (id, repo_id, path) VALUES ('d', 1, 'Trip/Packing.md');
      INSERT INTO live_grants (user_id, document_id, mount_id, issued_at) VALUES (2, 'd', 2, 't');
    `);
    v4.close();

    const migrated = new Db(file);
    const count = (table: string) => migrated.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n;
    expect(migrated.get('PRAGMA user_version')).toEqual({ user_version: MIGRATIONS.length });
    expect(
      ['users', 'invites', 'sessions', 'repos', 'repo_owners', 'vaults', 'shares', 'mounts', 'live_grants'].map(count),
    ).toEqual([2, 1, 1, 1, 1, 2, 1, 2, 1]);
    expect(migrated.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(migrated.get('PRAGMA foreign_keys')).toEqual({ foreign_keys: 1 });
    expect(() =>
      migrated.run(
        "INSERT INTO users (username, password_hash, author_name, author_email, created_at) VALUES ('ANNA', 'h', 'x', 'x', 't')",
      ),
    ).toThrow(/UNIQUE/);
    expect(() => migrated.run("INSERT INTO mounts (vault_id, kind, repo_id) VALUES (1, 'root', 1)")).toThrow(/UNIQUE/);
    expect(migrated.run("INSERT INTO vaults (user_id, name) VALUES (1, 'New')").id).toBe(1003);
    expect(migrated.all("SELECT seq FROM sqlite_sequence WHERE name = 'mounts'")).toEqual([{ seq: 1002 }]);
    // The deletion of the newest mount cascades, and its id is not used again.
    const mount = "INSERT INTO mounts (vault_id, kind, share_id, name) VALUES (2, 'share', 1, 'Trip')";
    migrated.run('DELETE FROM mounts WHERE id = 2');
    expect(count('live_grants')).toBe(0);
    const next = migrated.run(mount).id;
    expect(next).toBe(1003);
    migrated.run('DELETE FROM mounts WHERE id = ?', next);
    expect(migrated.run(mount).id).toBe(1004);
    migrated.close();
  });
});

describe('repo management', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  it('changes the alert step, the co-owners and the key, and disconnects only a repo without shares', async () => {
    const { remote, repo, mount } = await s.vaultWithRepo('marcel', 'Managed');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Shared/a.md', content: b64('a\n') }],
    });
    const subject = async () =>
      (await git(['log', '-1', '--format=%s', 'main'], { cwd: remote })).stdout.toString().trim();
    await s.save('marcel', mount);
    expect(await subject()).toBe('Initial import');
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Shared/b.md', content: b64('b\n') }],
    });
    await s.save('marcel', mount);
    expect(await subject()).toBe('marcel: saved 1 file via Vault Collab');

    const step = 5 * 1024 ** 3;
    expect(
      (await s.ok<RepoInfo>('marcel', 'PATCH', `/repos/${repo.id}`, { size_alert_step: step })).size_alert_step,
    ).toBe(step);
    expect((await s.ok<RepoInfo>('marcel', 'POST', `/repos/${repo.id}/owners`, { username: 'anna' })).owners).toEqual([
      'anna',
      'marcel',
    ]);
    expect((await s.ok<RepoInfo>('anna', 'DELETE', `/repos/${repo.id}/owners/anna`)).owners).toEqual(['marcel']);
    expect((await s.call('marcel', 'DELETE', `/repos/${repo.id}/owners/marcel`)).status).toBe(409);

    const share = await s.ok<OwnedShareInfo>('marcel', 'POST', '/shares', {
      repo_id: repo.id,
      path: 'Shared',
      recipient: 'anna',
      mode: 'rw',
    });
    const refused = await s.call<{ error: string }>('marcel', 'DELETE', `/repos/${repo.id}`);
    expect(refused.json.error).toBe('repo_shared');
    await s.ok('marcel', 'DELETE', `/shares/${share.id}`);
    // The clone contains the changes that are synced but not saved. Save them first, or the repo stays.
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Unsaved.md', content: b64('u\n') }],
    });
    const unsaved = await s.call<{ error: string }>('marcel', 'DELETE', `/repos/${repo.id}`);
    expect(unsaved.json.error).toBe('unsaved_changes');
    await s.save('marcel', mount);
    await s.ok('marcel', 'DELETE', `/repos/${repo.id}`);
    expect((await s.ok<MeResponse>('marcel', 'GET', '/me')).repos.some((r) => r.id === repo.id)).toBe(false);
  });

  it('rejects an SSH URL with a user or a host that ssh-keyscan reads as an option', async () => {
    for (const url of ['-fpackage.json:x', 'git@-oProxyCommand=x:vault.git', 'ssh://-fpackage.json/x']) {
      expect((await s.call('marcel', 'POST', '/repos', { url, auth_kind: 'ssh' })).status).toBe(400);
    }
    const repo = await s.ok<RepoInfo>('marcel', 'POST', '/repos', {
      url: 'git@git.example.org:m/x.git',
      auth_kind: 'ssh',
    });
    expect((await s.call('marcel', 'PATCH', `/repos/${repo.id}`, { url: '-fpackage.json:x' })).status).toBe(400);
    await s.ok('marcel', 'DELETE', `/repos/${repo.id}`);
  });

  it('rejects a Git host on a private address, if the admin does not permit it', async () => {
    const https = { auth_kind: 'https', username: 'marcel', token: 't' };
    for (const body of [
      { url: 'https://192.168.1.50/marcel/notes.git', ...https },
      { url: 'git@10.0.0.5:marcel/notes.git', auth_kind: 'ssh' },
      { url: 'ssh://git@localhost:2222/marcel/notes.git', auth_kind: 'ssh' },
    ]) {
      const r = await s.call<{ error: string }>('marcel', 'POST', '/repos', body);
      expect(r.status).toBe(400);
      expect(r.json.error).toBe('private_host');
    }
    const repo = await s.ok<RepoInfo>('marcel', 'POST', '/repos', {
      url: 'git@git.example.org:m/x.git',
      auth_kind: 'ssh',
    });
    expect(
      (await s.call<{ error: string }>('marcel', 'PATCH', `/repos/${repo.id}`, { url: 'git@[::1]:m/x.git' })).json
        .error,
    ).toBe('private_host');

    // The service accepts a permitted host until the admin removes it from the
    // list. After that, the verify step rejects it.
    s.config.privateGitHosts = ['192.168.1.0/24'];
    try {
      await s.ok('marcel', 'PATCH', `/repos/${repo.id}`, { url: 'git@192.168.1.50:m/x.git' });
    } finally {
      s.config.privateGitHosts = undefined;
    }
    const refused = await s.call<{ error: string; message: string }>('marcel', 'POST', `/repos/${repo.id}/verify`);
    expect(refused.json).toEqual({
      error: 'private_host',
      message: '192.168.1.50 is a private address. The admin can permit it in VAULT_COLLAB_PRIVATE_GIT_HOSTS',
    });
    expect((await s.ok<MeResponse>('marcel', 'GET', '/me')).repos.find((r) => r.id === repo.id)?.state).toBe(
      'unverified',
    );
    await s.ok('marcel', 'DELETE', `/repos/${repo.id}`);
  });

  it('accepts a new URL for a repo without a credential only while local remotes are permitted', async () => {
    const repo = await s.ok<RepoInfo>('marcel', 'POST', '/repos', {
      url: await s.newRemote('local-only'),
      auth_kind: 'none',
    });
    s.config.allowLocalRemotes = false;
    try {
      const clone = join(s.config.clonesDir, '1.git');
      const r = await s.call<{ message: string }>('marcel', 'PATCH', `/repos/${repo.id}`, { url: clone });
      expect(r.status).toBe(400);
      expect(r.json.message).toBe('auth_kind none is only for local test remotes');
      // The other settings of the repo can still change.
      await s.ok('marcel', 'PATCH', `/repos/${repo.id}`, { size_alert_step: 2 * 1024 ** 3 });
    } finally {
      s.config.allowLocalRemotes = true;
    }
    await s.ok('marcel', 'DELETE', `/repos/${repo.id}`);
  });

  it('never sends an HTTPS token to a host for which it was not given', async () => {
    const repo = await s.ok<RepoInfo>('marcel', 'POST', '/repos', {
      url: 'https://git.example.org/marcel/notes.git',
      auth_kind: 'https',
      username: 'marcel',
      token: 'marcels-token',
    });
    await s.ok('marcel', 'POST', `/repos/${repo.id}/owners`, { username: 'anna' });
    const secret = () =>
      JSON.parse(
        decryptSecret(
          s.config.masterKey,
          s.db.get<{ secret_enc: Uint8Array }>('SELECT secret_enc FROM repos WHERE id = ?', repo.id)!.secret_enc,
        ),
      );

    // If a co-owner moves the repo to her server, that server gets the token of Marcel at the next verify.
    const elsewhere = await s.call<{ message: string }>('anna', 'PATCH', `/repos/${repo.id}`, {
      url: 'https://evil.example/collect.git',
    });
    expect(elsewhere.status).toBe(400);
    expect(elsewhere.json.message).toMatch(/token again/);
    expect(
      (await s.call('anna', 'PATCH', `/repos/${repo.id}`, { url: 'https://git.example.org:8443/x.git' })).status,
    ).toBe(400);
    expect(secret()).toEqual({ username: 'marcel', token: 'marcels-token' });

    // A different path on the same host keeps the token. A different host with its own token replaces it.
    await s.ok('anna', 'PATCH', `/repos/${repo.id}`, { url: 'https://git.example.org/marcel/moved.git' });
    expect(secret()).toEqual({ username: 'marcel', token: 'marcels-token' });
    await s.ok('anna', 'PATCH', `/repos/${repo.id}`, {
      url: 'https://codeberg.example/anna/notes.git',
      username: 'anna',
      token: 'annas-token',
    });
    expect(secret()).toEqual({ username: 'anna', token: 'annas-token' });
    await s.ok('marcel', 'DELETE', `/repos/${repo.id}`);
  });

  it('changes an SSH deploy key, and the repo must then be verified again', async () => {
    const repo = await s.ok<RepoInfo>('marcel', 'POST', '/repos', {
      url: 'git@host.invalid:x/y.git',
      auth_kind: 'ssh',
    });
    const rotated = await s.ok<RepoInfo>('marcel', 'PATCH', `/repos/${repo.id}`, { rotate_key: true });
    expect(rotated.public_key).toMatch(/^ssh-ed25519 /);
    expect(rotated.public_key).not.toBe(repo.public_key);
    expect(rotated.state).toBe('unverified');
    expect((await s.call('marcel', 'PATCH', `/repos/${repo.id}`, { url: 'https://host.invalid/x.git' })).status).toBe(
      400,
    );
    const moved = await s.ok<RepoInfo>('marcel', 'PATCH', `/repos/${repo.id}`, {
      url: 'ssh://git@other.invalid:2222/x.git',
    });
    expect(moved.public_key).toBe(rotated.public_key);
    await s.ok('marcel', 'DELETE', `/repos/${repo.id}`);
  });
});

describe('admin page', () => {
  const s = useService({ people: ['marcel', 'anna'] });
  let annaTrip: number;
  beforeAll(async () => {
    // Anna keeps her mount of a folder that Marcel shared and then revoked.
    const { annaRoot } = await twoVaults(s);
    const repoId = (await s.ok<MeResponse>('marcel', 'GET', '/me')).repos[0]!.id;
    const share = await s.ok<OwnedShareInfo>('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Projects/Trip',
      recipient: 'anna',
      mode: 'rw',
    });
    const travel = (await s.ok<MeResponse>('anna', 'GET', '/me')).vaults.find((v) =>
      v.mounts.some((m) => m.id === annaRoot),
    )!;
    annaTrip = (
      await s.ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, {
        vault_id: travel.id,
        name: 'Trip',
      })
    ).id;
    await s.ok('marcel', 'DELETE', `/shares/${share.id}`);
  });

  it('gives the page without a session, with a strict content security policy', async () => {
    const page = await s.app.request('/admin');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(await page.text()).toContain('<script defer src="/admin/main.js"></script>');
    expect((await s.app.request('/admin/admin.css')).status).toBe(200);
  });

  it('gives the page as one bundled script, without its source files', async () => {
    const script = await s.app.request('/admin/main.js');
    expect(script.status).toBe(200);
    expect(script.headers.get('content-type')).toContain('javascript');
    // A classic script that contains Preact, without imports.
    const text = await script.text();
    expect(text).not.toMatch(/^\s*import\s|\bimport\(/m);
    expect(text.length).toBeGreaterThan(20_000);
    for (const path of ['/admin/main.tsx', '/admin/api.ts', '/admin/tsconfig.json', '/admin/pages/status.tsx']) {
      expect((await s.app.request(path)).status, path).not.toBe(200);
    }
  });

  it('writes one line for each request in the access log, without bodies and headers, and no lines for health checks', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
    try {
      const logged = createApp(s.db, { ...s.config, accessLog: true }).app;
      await logged.request('/healthz');
      await logged.request('/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'marcel', password: 'wrong-password', device_name: 'log test' }),
      });
      await logged.request('/me', { headers: { authorization: `Bearer ${s.tokens.marcel}` } });
    } finally {
      spy.mockRestore();
    }
    const plain = lines.map(stripVTControlCharacters);
    expect(plain).toEqual([
      expect.stringMatching(/^--> POST \/login 401 \d+m?s$/),
      expect.stringMatching(/^--> GET \/me 200 /),
    ]);
    expect(lines.join('\n')).not.toMatch(/wrong-password|Bearer/);
  });

  it('lists invites, sessions, vaults, repos and shares only for the admin, without secrets', async () => {
    for (const path of ['/admin/invites', '/admin/sessions', '/admin/overview', '/admin/users']) {
      expect((await s.call('anna', 'GET', path)).status, path).toBe(403);
    }
    const invites = await s.ok<{ used_by: string | null }[]>('admin', 'GET', '/admin/invites');
    expect(invites.some((i) => i.used_by === 'anna')).toBe(true);
    expect(JSON.stringify(invites)).not.toMatch(/token/);

    const sessions = await s.ok<{ id: number; username: string; current: boolean }[]>(
      'admin',
      'GET',
      '/admin/sessions',
    );
    expect(sessions.filter((s) => s.current).map((s) => s.username)).toEqual(['admin']);
    expect(JSON.stringify(sessions)).not.toMatch(/token_hash/);

    const overview = await s.ok<{
      vaults: { username: string; name: string; shared_folders: number }[];
      repos: Record<string, unknown>[];
      shares: unknown[];
    }>('admin', 'GET', '/admin/overview');
    expect(overview.vaults.length).toBeGreaterThan(0);
    // The mount of the revoked share stays until the next sync of Anna removes it. It is not a shared folder.
    expect(s.db.get('SELECT 1 AS x FROM mounts WHERE id = ?', annaTrip)).toBeDefined();
    expect(overview.vaults.find((v) => v.username === 'anna' && v.name === 'Travel')?.shared_folders).toBe(0);
    expect(overview.shares.length).toBeGreaterThan(0);
    expect(overview.repos[0]).not.toHaveProperty('public_key');
    expect(JSON.stringify(overview)).not.toMatch(/secret/);

    // The end of a user's session logs that device out.
    const extra = await s.ok<{ token: string }>(null, 'POST', '/login', {
      username: 'marcel',
      password: passwordOf('marcel'),
      device_name: 'to be ended',
    });
    s.tokens.marcelExtra = extra.token;
    const target = (await s.ok<{ id: number; device_name: string }[]>('admin', 'GET', '/admin/sessions')).find(
      (s) => s.device_name === 'to be ended',
    )!;
    await s.ok('admin', 'DELETE', `/admin/sessions/${target.id}`);
    expect((await s.call('marcelExtra', 'GET', '/me')).status).toBe(401);
  });
});

describe('file sizes', () => {
  const s = useService({ people: ['marcel'] });
  let marcelRoot: number;
  beforeAll(async () => {
    marcelRoot = (await s.vaultWithRepo('marcel', 'Personal')).mount;
  });

  it('gives the limits, and rejects more inline content in one request than permitted', async () => {
    const me = await s.ok<MeResponse>('marcel', 'GET', '/me');
    expect(me.limits).toEqual({
      max_file_bytes: 25 * 1024 * 1024,
      max_commit_bytes: 8 * 1024 * 1024,
      max_inline_bytes: 1024 * 1024,
      max_piece_bytes: 4 * 1024 * 1024,
      max_changes_per_commit: 50,
      max_snapshot_bytes: 50 * 1024 * 1024,
      snapshot_quota_bytes: 500 * 1024 * 1024,
    });
    const mib = (n: number, fill: number) => Buffer.alloc(Math.round(n * 1024 * 1024), fill).toString('base64');
    const commit = (changes: unknown[]) =>
      s.call<{ error: string }>('marcel', 'POST', `/mounts/${marcelRoot}/changes`, { changes });

    // This is below the body limit, which has space for the JSON, but above the content limit.
    const split = await commit([
      { op: 'create', path: 'Media/a.png', content: mib(4.3, 2) },
      { op: 'create', path: 'Media/b.png', content: mib(4.3, 3) },
    ]);
    expect([split.status, split.json.error]).toEqual([413, 'commit_too_large']);
  });

  it('accepts the largest valid commit, and rejects a larger body before it reads all of it', async () => {
    const mib = (n: number, fill: number) => Buffer.alloc(n * 1024 * 1024, fill).toString('base64');
    const commit = (changes: unknown[]) =>
      s.call<{ error: string }>('marcel', 'POST', `/mounts/${marcelRoot}/changes`, { changes });
    // The limit does not increase with the maximum file size, because a larger file is uploaded first as raw bytes.
    const largest = await commit([{ op: 'create', path: 'Media/largest.png', content: mib(8, 5) }]);
    expect(largest.status).toBe(200);
    const tooBig = await commit([{ op: 'create', path: 'Media/too big.png', content: mib(9, 6) }]);
    expect([tooBig.status, tooBig.json.error]).toEqual([413, 'body_too_large']);

    // A body of unknown length, in parts: the service reads approximately the limit and no more.
    const streamed = async (who: string | null, path: string) => {
      let sent = 0;
      const chunk = new Uint8Array(64 * 1024).fill(0x20);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 200 * 1024 * 1024) controller.close();
          else {
            sent += chunk.length;
            controller.enqueue(chunk);
          }
        },
      });
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (who) headers.authorization = `Bearer ${s.tokens[who]}`;
      const res = await s.app.request(path, { method: 'POST', headers, body: stream, duplex: 'half' } as RequestInit);
      return { status: res.status, error: ((await res.json()) as { error: string }).error, sent };
    };
    const commitLimit = MAX_COMMIT_BODY_BYTES;
    const toCommit = await streamed('marcel', `/mounts/${marcelRoot}/changes`);
    expect([toCommit.status, toCommit.error]).toEqual([413, 'body_too_large']);
    expect(toCommit.sent).toBeLessThan(commitLimit + 1024 * 1024);
    const toLogin = await streamed(null, '/login');
    expect([toLogin.status, toLogin.error]).toEqual([413, 'body_too_large']);
    expect(toLogin.sent).toBeLessThan(1024 * 1024);
    // Without a session, the service also does not read a commit body above the small limit.
    const anonymous = await streamed(null, `/mounts/${marcelRoot}/changes`);
    expect(anonymous.status).toBe(401);
    expect(anonymous.sent).toBeLessThan(1024 * 1024);
  });

  it('rejects a large body on all the other routes with 413', async () => {
    const r = await s.call<{ error: string }>('marcel', 'PATCH', '/me', { author_name: 'x'.repeat(65 * 1024) });
    expect([r.status, r.json.error]).toEqual([413, 'body_too_large']);
    const login = await s.call<{ error: string }>(null, 'POST', '/login', {
      username: 'marcel',
      password: 'p'.repeat(65 * 1024),
      device_name: 'big',
    });
    expect([login.status, login.json.error]).toEqual([413, 'body_too_large']);
  });

  it('uses the maximum from VAULT_COLLAB_MAX_FILE_MB', () => {
    const env = { VAULT_COLLAB_MASTER_KEY: Buffer.alloc(32).toString('base64') };
    expect(loadConfig(env).maxFileBytes).toBe(25 * 1024 * 1024);
    expect(loadConfig({ ...env, VAULT_COLLAB_MAX_FILE_MB: '100' }).maxFileBytes).toBe(100 * 1024 * 1024);
    for (const bad of ['0', '1.5', 'lots', '4096']) {
      expect(() => loadConfig({ ...env, VAULT_COLLAB_MAX_FILE_MB: bad }), bad).toThrow(/VAULT_COLLAB_MAX_FILE_MB/);
    }
  });

  it('rejects a number setting that is not an integer in its range, and does not run with NaN', () => {
    const env = { VAULT_COLLAB_MASTER_KEY: Buffer.alloc(32).toString('base64') };
    for (const name of [
      'PORT',
      'VAULT_COLLAB_FETCH_INTERVAL_MS',
      'VAULT_COLLAB_BACKUP_INTERVAL_MS',
      'VAULT_COLLAB_AUTOSAVE_HOUR',
    ]) {
      expect(() => loadConfig({ ...env, [name]: '5 min' }), name).toThrow(new RegExp(`^${name} must be`));
    }
    expect(loadConfig({ ...env, PORT: '9000', VAULT_COLLAB_AUTOSAVE_HOUR: 'off' })).toMatchObject({
      port: 9000,
      autosaveHour: null,
    });
  });
});

describe('paths in the tree of the owner', () => {
  const s = useService({ people: ['marcel', 'anna'] });

  /** A commit with a tree that Git never writes from a working tree. */
  async function craftedCommit(remote: string): Promise<{ escapeSha: string }> {
    const object = async (args: string[], input: string) =>
      (await git(args, { cwd: remote, input })).stdout.toString().trim();
    const blob = (text: string) => object(['hash-object', '-w', '--stdin'], text);
    const tree = (lines: string[]) => object(['mktree'], lines.map((l) => `${l}\n`).join(''));
    const note = await blob('# Note\n');
    const outside = await blob('outside the shared folder\n');
    const up = await tree([`100644 blob ${outside}\tEscape.md`]);
    const dotGit = await tree([`100644 blob ${outside}\tconfig`]);
    const shared = await tree([
      `100644 blob ${note}\tNote.md`,
      `040000 tree ${up}\t..`,
      `040000 tree ${dotGit}\t.GIT`,
      `100644 blob ${outside}\tback\\slash.md`,
    ]);
    const top = await tree([`040000 tree ${shared}\tShared`]);
    const commit = (
      await git(['commit-tree', top, '-m', 'crafted'], {
        cwd: remote,
        env: { GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' },
      })
    ).stdout
      .toString()
      .trim();
    await git(['update-ref', 'refs/heads/main', commit], { cwd: remote });
    return { escapeSha: outside };
  }

  it('does not include entries with a path that is not valid, for an owner and for a recipient', async () => {
    const remote = await s.newRemote('crafted');
    const { escapeSha } = await craftedCommit(remote);
    const repo = await s.ok<RepoInfo>('marcel', 'POST', '/repos', { url: remote, branch: 'main', auth_kind: 'none' });
    await s.ok('marcel', 'POST', `/repos/${repo.id}/verify`);

    const own = await s.ok<VaultInfo>('marcel', 'POST', '/vaults', { name: 'Crafted' });
    const ownRoot = (await s.ok<VaultInfo>('marcel', 'PUT', `/vaults/${own.id}/root`, { repo_id: repo.id })).mounts[0]!;
    const ownTree = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${ownRoot.id}/tree`);
    expect(ownTree.files.map((f) => f.path)).toEqual(['Shared/Note.md']);

    const share = await s.ok<OwnedShareInfo>('marcel', 'POST', '/shares', {
      repo_id: repo.id,
      path: 'Shared',
      recipient: 'anna',
      mode: 'rw',
    });
    const vault = await s.ok<VaultInfo>('anna', 'POST', '/vaults', { name: 'From crafted' });
    const mount = await s.ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, {
      vault_id: vault.id,
      name: 'Shared',
    });
    const tree = await s.ok<TreeResponse>('anna', 'GET', `/mounts/${mount.id}/tree`);
    expect(tree.files.map((f) => f.path)).toEqual(['Note.md']);
    expect((await s.call('anna', 'GET', `/mounts/${mount.id}/blob/${escapeSha}`)).status).toBe(404);
  });
});
