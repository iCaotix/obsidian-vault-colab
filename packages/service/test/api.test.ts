import { readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { stripVTControlCharacters } from 'node:util';
import type {
  MeResponse,
  OwnedShareInfo,
  RepoInfo,
  SaveResponse,
  SessionInfo,
  TreeResponse,
  VaultInfo,
} from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootstrapAdmin, createApp, maxCommitBodyBytes } from '../src/app.ts';
import { type Config, loadConfig } from '../src/config.ts';
import { Db, MIGRATIONS } from '../src/db.ts';
import { git } from '../src/git/exec.ts';
import { BareRepo } from '../src/git/repo.ts';
import { decryptSecret } from '../src/security.ts';

let root: string;
let db: Db;
let app: ReturnType<typeof createApp>['app'];
let config: Config;
const tokens: Record<string, string> = {};

const b64 = (s: string) => Buffer.from(s).toString('base64');

async function call<T = unknown>(
  who: string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: T }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (who) headers.authorization = `Bearer ${tokens[who]}`;
  const res = await app.request(path, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = text;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // binary bodies stay text
  }
  return { status: res.status, json: json as T };
}

async function ok<T = unknown>(who: string | null, method: string, path: string, body?: unknown): Promise<T> {
  const r = await call<T>(who, method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}

/** Save a mount's unsaved changes: one commit on the branch. */
async function save(who: string, mountId: number): Promise<SaveResponse> {
  return ok<SaveResponse>(who, 'POST', `/mounts/${mountId}/save`);
}

async function branchFile(remote: string, path: string): Promise<string | null> {
  try {
    return (await git(['show', `main:${path}`], { cwd: remote })).stdout.toString();
  } catch {
    return null;
  }
}

async function newRemote(name: string): Promise<string> {
  const dir = join(root, `${name}.git`);
  await git(['init', '--quiet', '--bare', '--initial-branch=main', dir]);
  return dir;
}

async function login(username: string, password: string) {
  const r = await ok<{ token: string }>(null, 'POST', '/login', { username, password, device_name: 'test' });
  tokens[username] = r.token;
}

async function invite(): Promise<string> {
  return (await ok<{ token: string }>('admin', 'POST', '/invites')).token;
}

async function sha(who: string, mountId: number, path: string): Promise<string> {
  const tree = await ok<TreeResponse>(who, 'GET', `/mounts/${mountId}/tree`);
  const f = tree.files.find((x) => x.path === path);
  if (!f) throw new Error(`${path} not in mount ${mountId}`);
  return f.sha;
}

let marcelRoot: number;
let annaRoot: number;
let annaTrip: number;
let shareId: number;
let marcelRemote: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-api-'));
  config = {
    port: 0,
    dataDir: root,
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'clones'),
    masterKey: Buffer.alloc(32, 7),
    publicHost: 'colab.example',
    adminPassword: 'admin-password-123',
    allowLocalRemotes: true,
    fetchIntervalMs: 0,
    workBackupMs: 0,
    autosaveHour: null,
    backupDir: join(root, 'backup'),
    backupIntervalMs: 0,
    maxFileBytes: 25 * 1024 * 1024,
  };
  db = new Db(config.dbFile);
  await bootstrapAdmin(db, config);
  app = createApp(db, config).app;
  await login('admin', 'admin-password-123');
});

afterAll(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

describe('accounts', () => {
  it('registers users only with a valid, unused invite', async () => {
    const marcelInvite = await invite();
    await ok(null, 'POST', '/register', {
      invite: marcelInvite,
      username: 'marcel',
      password: 'marcel-password',
      author_name: 'Marcel',
    });
    const reuse = await call(null, 'POST', '/register', {
      invite: marcelInvite,
      username: 'mallory',
      password: 'mallory-password',
      author_name: 'M',
    });
    expect(reuse.status).toBe(403);

    await ok(null, 'POST', '/register', {
      invite: await invite(),
      username: 'anna',
      password: 'anna-password-1',
      author_name: 'Anna',
    });
    await login('marcel', 'marcel-password');
    await login('anna', 'anna-password-1');

    expect((await call('anna', 'POST', '/invites')).status).toBe(403);
    expect((await call(null, 'GET', '/me')).status).toBe(401);
    expect(
      (await call(null, 'POST', '/login', { username: 'anna', password: 'nope-nope-nope', device_name: 'x' })).status,
    ).toBe(401);

    const me = await ok<MeResponse>('anna', 'GET', '/me');
    expect(me.user.author_email).toBe('anna@users.noreply.colab.example');
  });
});

describe('repos, vaults and root mounts', () => {
  it('connects and verifies repos and syncs a root mount', async () => {
    marcelRemote = await newRemote('marcel');
    const repo = await ok<RepoInfo>('marcel', 'POST', '/repos', { url: marcelRemote, auth_kind: 'none' });
    expect(repo.state).toBe('unverified');
    expect((await ok<RepoInfo>('marcel', 'POST', `/repos/${repo.id}/verify`)).state).toBe('ok');

    const vault = await ok<VaultInfo>('marcel', 'POST', '/vaults', { name: 'Personal' });
    const withRoot = await ok<VaultInfo>('marcel', 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id });
    marcelRoot = withRoot.mounts[0]!.id;

    expect(await ok<TreeResponse>('marcel', 'GET', `/mounts/${marcelRoot}/tree`)).toEqual({
      head: null,
      files: [],
      unsaved: [],
      ignore: '',
    });
    const { head } = await ok<{ head: string }>('marcel', 'POST', `/mounts/${marcelRoot}/changes`, {
      changes: [
        { op: 'create', path: 'Projects/Trip/Packing.md', content: b64('- tent\n') },
        { op: 'create', path: 'Inbox.md', content: b64('private\n') },
        { op: 'create', path: '.obsidian/app.json', content: b64('{}\n') },
      ],
    });
    const tree = await ok<TreeResponse>('marcel', 'GET', `/mounts/${marcelRoot}/tree`);
    expect(tree.head).toBe(head);
    expect(tree.files.map((f) => f.path).sort()).toEqual([
      '.obsidian/app.json',
      'Inbox.md',
      'Projects/Trip/Packing.md',
    ]);
    // Synced, not saved: nothing on the branch yet.
    expect(tree.unsaved!.sort()).toEqual(['.obsidian/app.json', 'Inbox.md', 'Projects/Trip/Packing.md']);
    expect(await branchFile(marcelRemote, 'Inbox.md')).toBeNull();
    const saved = await save('marcel', marcelRoot);
    expect(saved.saved).toBe(3);
    expect(await branchFile(marcelRemote, 'Inbox.md')).toBe('private\n');
    expect(
      (await git(['log', '-1', '--format=%an|%cn|%s', 'main'], { cwd: marcelRemote })).stdout.toString().trim(),
    ).toBe('Marcel|Vault Colab|Initial import');
    expect((await ok<TreeResponse>('marcel', 'GET', `/mounts/${marcelRoot}/tree`)).unsaved).toEqual([]);
    expect(await save('marcel', marcelRoot)).toMatchObject({ saved: 0, commit: null });

    const annaRepo = await ok<RepoInfo>('anna', 'POST', '/repos', { url: await newRemote('anna'), auth_kind: 'none' });
    await ok('anna', 'POST', `/repos/${annaRepo.id}/verify`);
    const travel = await ok<VaultInfo>('anna', 'POST', '/vaults', { name: 'Travel' });
    annaRoot = (await ok<VaultInfo>('anna', 'PUT', `/vaults/${travel.id}/root`, { repo_id: annaRepo.id })).mounts[0]!
      .id;
    await ok('anna', 'POST', `/mounts/${annaRoot}/changes`, {
      changes: [{ op: 'create', path: 'Ideas/List.md', content: b64('ideas\n') }],
    });

    // Anna cannot reach Marcel's repo or mount.
    expect((await call('anna', 'GET', `/mounts/${marcelRoot}/tree`)).status).toBe(404);
    expect((await call('anna', 'POST', `/repos/${repo.id}/verify`)).status).toBe(404);
    expect((await call('anna', 'PUT', `/vaults/${travel.id}/root`, { repo_id: repo.id })).status).toBe(404);
  });

  it('takes names git would read as pathspecs literally', async () => {
    const commit = (changes: unknown[]) => ok('marcel', 'POST', `/mounts/${marcelRoot}/changes`, { changes });
    const names = [':magic.md', 'Notes/[draft] *idea?.md'];
    await commit(names.map((path) => ({ op: 'create', path, content: b64('one\n') })));
    // An update has to find the file's sha at exactly this path, or it is a conflict forever.
    await commit(
      await Promise.all(
        names.map(async (path) => ({
          op: 'update',
          path,
          sha: await sha('marcel', marcelRoot, path),
          content: b64('two\n'),
        })),
      ),
    );
    await commit(
      await Promise.all(
        names.map(async (path) => ({ op: 'delete', path, sha: await sha('marcel', marcelRoot, path) })),
      ),
    );
    const tree = await ok<TreeResponse>('marcel', 'GET', `/mounts/${marcelRoot}/tree`);
    expect(tree.files.filter((f) => names.includes(f.path))).toEqual([]);
  });
});

describe('shares', () => {
  it('offers a folder, which the recipient sees without its path', async () => {
    const repoId = (await ok<MeResponse>('marcel', 'GET', '/me')).repos[0]!.id;
    expect(
      (await call('marcel', 'POST', '/shares', { repo_id: repoId, path: '', recipient: 'anna', mode: 'rw' })).status,
    ).toBe(400);
    expect(
      (await call('marcel', 'POST', '/shares', { repo_id: repoId, path: 'Nope', recipient: 'anna', mode: 'rw' }))
        .status,
    ).toBe(404);

    const share = await ok<OwnedShareInfo>('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Projects/Trip',
      recipient: 'anna',
      mode: 'rw',
    });
    shareId = share.id;
    expect(share.path).toBe('Projects/Trip/');

    const nested = await call('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Projects',
      recipient: 'admin',
      mode: 'ro',
    });
    expect(nested.status).toBe(409);

    const offered = (await ok<MeResponse>('anna', 'GET', '/me')).shares_offered;
    expect(offered).toEqual([{ id: shareId, shared_by: 'marcel', folder_name: 'Trip', mode: 'rw', state: 'offered' }]);
    expect(JSON.stringify(offered)).not.toContain('Projects');
  });

  it('mounts it under a name that does not clash', async () => {
    const travel = (await ok<MeResponse>('anna', 'GET', '/me')).vaults[0]!;
    const clash = await call('anna', 'POST', `/shares/${shareId}/mounts`, { vault_id: travel.id, name: 'ideas' });
    expect(clash.status).toBe(409);
    for (const name of ['.obsidian', '.trash', 'a/b']) {
      const bad = await call('anna', 'POST', `/shares/${shareId}/mounts`, { vault_id: travel.id, name });
      expect(bad.status, name).toBe(400);
    }
    const mount = await ok<{ id: number }>('anna', 'POST', `/shares/${shareId}/mounts`, {
      vault_id: travel.id,
      name: 'Trip',
    });
    annaTrip = mount.id;
    // Once per vault: a second folder of the same files would sync against the first.
    const again = await call<{ error: string }>('anna', 'POST', `/shares/${shareId}/mounts`, {
      vault_id: travel.id,
      name: 'Trip again',
    });
    expect([again.status, again.json.error]).toEqual([409, 'already_mounted']);
    const mounts = (await ok<MeResponse>('anna', 'GET', '/me')).vaults[0]!.mounts;
    expect(mounts.find((m) => m.id === annaTrip)?.share_id).toBe(shareId);

    const tree = await ok<TreeResponse>('anna', 'GET', `/mounts/${annaTrip}/tree`);
    expect(tree.files.map((f) => f.path)).toEqual(['Packing.md']);
    expect((await call('anna', 'PATCH', `/mounts/${annaTrip}`, { name: '.obsidian' })).status).toBe(400);

    // The root mount refuses writes into the share mount's folder.
    const intoMount = await call('anna', 'POST', `/mounts/${annaRoot}/changes`, {
      changes: [{ op: 'create', path: 'Trip/x.md', content: b64('x\n') }],
    });
    expect(intoMount.status).toBe(400);
  });

  it('serves only blobs inside the mount', async () => {
    const packing = await sha('anna', annaTrip, 'Packing.md');
    const blob = await app.request(`/mounts/${annaTrip}/blob/${packing}`, {
      headers: { authorization: `Bearer ${tokens.anna}` },
    });
    expect(await blob.text()).toBe('- tent\n');

    const inbox = await sha('marcel', marcelRoot, 'Inbox.md');
    expect((await call('anna', 'GET', `/mounts/${annaTrip}/blob/${inbox}`)).status).toBe(404);
  });

  it("saves the recipient's edit to the owner's repo with the recipient as author", async () => {
    const before = await sha('anna', annaTrip, 'Packing.md');
    await ok('anna', 'POST', `/mounts/${annaTrip}/changes`, {
      changes: [
        { op: 'update', path: 'Packing.md', sha: before, content: b64('- tent\n- stove\n') },
        { op: 'create', path: 'Route.md', content: b64('north, then along the coast\n') },
      ],
    });
    // The owner sees it before anyone saves, and changes a file in the folder and one outside it.
    const marcelTree = await ok<TreeResponse>('marcel', 'GET', `/mounts/${marcelRoot}/tree`);
    expect(marcelTree.files.map((f) => f.path)).toContain('Projects/Trip/Route.md');
    expect(marcelTree.unsaved).toContain('Projects/Trip/Route.md');
    await ok('marcel', 'POST', `/mounts/${marcelRoot}/changes`, {
      changes: [
        { op: 'update', path: 'Inbox.md', sha: await sha('marcel', marcelRoot, 'Inbox.md'), content: b64('mine\n') },
        {
          op: 'update',
          path: 'Projects/Trip/Packing.md',
          sha: await sha('marcel', marcelRoot, 'Projects/Trip/Packing.md'),
          content: b64('- tent\n- stove\n- map\n'),
        },
      ],
    });
    expect((await ok<TreeResponse>('anna', 'GET', `/mounts/${annaTrip}/tree`)).unsaved!.sort()).toEqual([
      'Packing.md',
      'Route.md',
    ]);

    // Anna's save takes the folder, Marcel's edit in it too, and nothing outside it.
    expect(await save('anna', annaTrip)).toMatchObject({ saved: 2 });
    const log = (await git(['log', '-1', '--format=%an <%ae>|%cn <%ce>|%B', 'main'], { cwd: marcelRemote })).stdout
      .toString()
      .trim();
    expect(log).toBe(
      'Anna <anna@users.noreply.colab.example>|Vault Colab <noreply@colab.example>|anna: saved 2 files via Vault Colab\n\n' +
        'Co-authored-by: Marcel <marcel@users.noreply.colab.example>',
    );
    expect(await branchFile(marcelRemote, 'Projects/Trip/Packing.md')).toBe('- tent\n- stove\n- map\n');
    expect(await branchFile(marcelRemote, 'Inbox.md')).toBe('private\n');
    expect((await ok<TreeResponse>('marcel', 'GET', `/mounts/${marcelRoot}/tree`)).unsaved).toEqual(['Inbox.md']);
    expect(await save('marcel', marcelRoot)).toMatchObject({ saved: 1 });
    expect((await git(['log', '-1', '--format=%an|%s', 'main'], { cwd: marcelRemote })).stdout.toString().trim()).toBe(
      'Marcel|marcel: saved 1 file via Vault Colab',
    );

    // The old sha is stale now.
    const stale = await call<{ error: string; paths: string[] }>('anna', 'POST', `/mounts/${annaTrip}/changes`, {
      changes: [{ op: 'update', path: 'Packing.md', sha: before, content: b64('lost\n') }],
    });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ error: 'conflict', paths: ['Packing.md'] });
  });

  it('keeps the recipient inside the shared folder', async () => {
    for (const path of ['../Inbox.md', '../../Inbox.md', '/Inbox.md', '.git/config']) {
      const r = await call('anna', 'POST', `/mounts/${annaTrip}/changes`, {
        changes: [{ op: 'create', path, content: b64('x\n') }],
      });
      expect(r.status, path).toBe(400);
    }
  });

  it('refuses to let the recipient delete the last file', async () => {
    const tree = await ok<TreeResponse>('anna', 'GET', `/mounts/${annaTrip}/tree`);
    const r = await call<{ error: string }>('anna', 'POST', `/mounts/${annaTrip}/changes`, {
      changes: tree.files.map((f) => ({ op: 'delete', path: f.path, sha: f.sha })),
    });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe('would_empty_share');
  });

  it('pauses a share whose folder the owner removed, and resumes when it is back', async () => {
    const owner = await ok<TreeResponse>('marcel', 'GET', `/mounts/${marcelRoot}/tree`);
    const trip = owner.files.filter((f) => f.path.startsWith('Projects/Trip/'));
    expect(trip.length).toBeGreaterThan(0);
    const contents = new Map<string, string>();
    for (const f of trip) {
      const res = await app.request(`/mounts/${marcelRoot}/blob/${f.sha}`, {
        headers: { authorization: `Bearer ${tokens.marcel}` },
      });
      contents.set(f.path, await res.text());
    }
    await ok('marcel', 'POST', `/mounts/${marcelRoot}/changes`, {
      changes: trip.map((f) => ({ op: 'delete', path: f.path, sha: f.sha })),
    });

    // The owner's commit already marked it; the recipient gets no empty tree.
    expect((await ok<MeResponse>('marcel', 'GET', '/me')).shares_owned[0]!.state).toBe('broken');
    const paused = await call<{ error: string }>('anna', 'GET', `/mounts/${annaTrip}/tree`);
    expect(paused.status).toBe(409);
    expect(paused.json.error).toBe('share_broken');
    const mount = (await ok<MeResponse>('anna', 'GET', '/me')).vaults[0]!.mounts.find((m) => m.id === annaTrip);
    expect(mount?.state).toBe('broken');

    await ok('marcel', 'POST', `/mounts/${marcelRoot}/changes`, {
      changes: [...contents].map(([path, text]) => ({ op: 'create', path, content: b64(text) })),
    });
    expect((await ok<MeResponse>('marcel', 'GET', '/me')).shares_owned[0]!.state).toBe('active');
    const back = await ok<TreeResponse>('anna', 'GET', `/mounts/${annaTrip}/tree`);
    expect(back.files.map((f) => f.path).sort()).toEqual(['Packing.md', 'Route.md']);
  });

  it('lets no answer be cached, errors included', async () => {
    const tree = await ok<TreeResponse>('anna', 'GET', `/mounts/${annaTrip}/tree`);
    const answers = [
      await app.request('/healthz'),
      await app.request('/me'),
      await app.request('/me', { headers: { authorization: `Bearer ${tokens.anna}` } }),
      await app.request(`/mounts/${annaTrip}/blob/${tree.files[0]!.sha}`, {
        headers: { authorization: `Bearer ${tokens.anna}` },
      }),
      await app.request('/mounts/999999/tree', { headers: { authorization: `Bearer ${tokens.anna}` } }),
    ];
    expect(answers.map((r) => r.status)).toEqual([200, 401, 200, 200, 404]);
    expect(answers.map((r) => r.headers.get('cache-control'))).toEqual(Array(5).fill('no-store'));
  });

  it('enforces read-only and revocation', async () => {
    await ok('marcel', 'PATCH', `/shares/${shareId}`, { mode: 'ro' });
    const route = await sha('anna', annaTrip, 'Route.md');
    const ro = await call('anna', 'POST', `/mounts/${annaTrip}/changes`, {
      changes: [{ op: 'delete', path: 'Route.md', sha: route }],
    });
    expect(ro.status).toBe(403);

    await ok('marcel', 'DELETE', `/shares/${shareId}`);
    const gone = await call<{ error: string }>('anna', 'GET', `/mounts/${annaTrip}/tree`);
    expect(gone.status).toBe(410);
    expect(gone.json.error).toBe('mount_gone');
    // A 410 without cache headers would be replayed by Obsidian for any later mount with this id.
    const raw = await app.request(`/mounts/${annaTrip}/tree`, { headers: { authorization: `Bearer ${tokens.anna}` } });
    expect([raw.status, raw.headers.get('cache-control')]).toEqual([410, 'no-store']);
    const mount = (await ok<MeResponse>('anna', 'GET', '/me')).vaults[0]!.mounts.find((m) => m.id === annaTrip);
    expect(mount?.state).toBe('revoked');
  });
});

/** Replace the remote's main with an unrelated commit, as a force push would. */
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

describe('history rewritten on the host', () => {
  it('is noted at the next tree read or save, the new head is taken, and unsaved files stay', async () => {
    const remote = await newRemote('rewritten');
    const repo = await ok<RepoInfo>('marcel', 'POST', '/repos', { url: remote, auth_kind: 'none' });
    await ok('marcel', 'POST', `/repos/${repo.id}/verify`);
    const vault = await ok<VaultInfo>('marcel', 'POST', '/vaults', { name: 'Rewritten' });
    const mount = (await ok<VaultInfo>('marcel', 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id })).mounts[0]!
      .id;
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'a.md', content: b64('a\n') }],
    });
    const { commit: first } = await save('marcel', mount);
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'unsaved.md', content: b64('u\n') }],
    });
    const detail = async () =>
      (await ok<MeResponse>('marcel', 'GET', '/me')).repos.find((r) => r.id === repo.id)!.state_detail;
    expect(await detail()).toBeNull();

    // Seen by a tree read: the saved file follows the branch, the unsaved one stays.
    const second = await rewriteRemote(remote, { 'b.md': 'b\n' });
    const tree = await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(tree.files.map((f) => f.path)).toEqual(['b.md', 'unsaved.md']);
    expect(tree.unsaved).toEqual(['unsaved.md']);
    expect(await detail()).toMatch(
      new RegExp(
        `^history rewritten .*${first!.slice(0, 12)} is not in .*${second.slice(0, 12)}; ` +
          `it dropped 1 file, now deleted on every device: a.md. They are in ${first!.slice(0, 12)}$`,
      ),
    );

    // Seen by a save, which builds on the new head.
    const third = await rewriteRemote(remote, { 'c.md': 'c\n' });
    const saved = await save('marcel', mount);
    expect(await detail()).toMatch(
      new RegExp(`${second.slice(0, 12)} is not in .*${third.slice(0, 12)}; it dropped 1 file, .*: b\\.md\\.`),
    );
    expect((await git(['rev-parse', `${saved.commit}^`], { cwd: remote })).stdout.toString().trim()).toBe(third);
    expect(await branchFile(remote, 'unsaved.md')).toBe('u\n');
    expect(await branchFile(remote, 'c.md')).toBe('c\n');
  });
});

describe('branch deleted on the host', () => {
  it('keeps syncing against the working copy, and pauses saves until it is back', async () => {
    const remote = await newRemote('branchless');
    const repo = await ok<RepoInfo>('marcel', 'POST', '/repos', { url: remote, auth_kind: 'none' });
    await ok('marcel', 'POST', `/repos/${repo.id}/verify`);
    const vault = await ok<VaultInfo>('marcel', 'POST', '/vaults', { name: 'Branchless' });
    const mount = (await ok<VaultInfo>('marcel', 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id })).mounts[0]!
      .id;
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'a.md', content: b64('a\n') }],
    });
    const { commit: head } = await save('marcel', mount);

    await git(['update-ref', '-d', 'refs/heads/main'], { cwd: remote });
    // Never an empty tree: the working copy serves as it was.
    const read = await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(read.files.map((f) => f.path)).toEqual(['a.md']);
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'b.md', content: b64('b\n') }],
    });
    const paused = await call<{ error: string }>('marcel', 'POST', `/mounts/${mount}/save`);
    expect(paused.status).toBe(409);
    expect(paused.json.error).toBe('branch_missing');
    expect((await git(['for-each-ref', 'refs/heads'], { cwd: remote })).stdout.toString()).toBe('');

    await git(['update-ref', 'refs/heads/main', head!], { cwd: remote });
    const back = await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(back.files.map((f) => f.path)).toEqual(['a.md', 'b.md']);
    expect(back.unsaved).toEqual(['b.md']);
    expect(await save('marcel', mount)).toMatchObject({ saved: 1 });
    expect(await branchFile(remote, 'b.md')).toBe('b\n');
  });
});

describe('blob reads', () => {
  it('list the tree once per head, not once per blob', async () => {
    const remote = await newRemote('many');
    const repo = await ok<RepoInfo>('marcel', 'POST', '/repos', { url: remote, auth_kind: 'none' });
    await ok('marcel', 'POST', `/repos/${repo.id}/verify`);
    const vault = await ok<VaultInfo>('marcel', 'POST', '/vaults', { name: 'Many' });
    const mount = (await ok<VaultInfo>('marcel', 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id })).mounts[0]!
      .id;
    for (let batch = 0; batch < 3; batch++) {
      const changes = Array.from({ length: 40 }, (_, i) => ({
        op: 'create',
        path: `n/${batch}-${i}.md`,
        content: b64(`note ${batch}-${i}\n`),
      }));
      await ok('marcel', 'POST', `/mounts/${mount}/changes`, { changes });
    }
    const tree = await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
    expect(tree.files).toHaveLength(120);

    const listTree = vi.spyOn(BareRepo.prototype, 'listTree');
    try {
      for (const f of tree.files) {
        const res = await app.request(`/mounts/${mount}/blob/${f.sha}`, {
          headers: { authorization: `Bearer ${tokens.marcel}` },
        });
        expect(res.status).toBe(200);
      }
      expect(listTree).not.toHaveBeenCalled();
    } finally {
      listTree.mockRestore();
    }
  });
});

describe('rate limits', () => {
  const limited = () =>
    createApp(db, { ...config, trustProxy: true, rateLimits: { commitsPerMinute: 2, loginsPerMinute: 3 } }).app;
  const post = (a: ReturnType<typeof limited>, path: string, body: unknown, headers: Record<string, string> = {}) =>
    a.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  it('limits login attempts per client address and per username', async () => {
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

    // Other addresses are fine, until one username has had its attempts.
    for (let i = 0; i < 3; i++) expect((await attempt(`198.51.100.${i}`)).status).toBe(401);
    expect((await attempt('198.51.100.200')).status).toBe(429);
  });

  it('limits commits per user', async () => {
    const a = limited();
    const commit = (path: string) =>
      post(
        a,
        `/mounts/${marcelRoot}/changes`,
        { changes: [{ op: 'create', path, content: b64('x\n') }] },
        { authorization: `Bearer ${tokens.marcel}` },
      );
    expect((await commit('Limited/1.md')).status).toBe(200);
    expect((await commit('Limited/2.md')).status).toBe(200);
    expect((await commit('Limited/3.md')).status).toBe(429);
    // Reads have their own budget.
    const tree = await a.request(`/mounts/${marcelRoot}/tree`, {
      headers: { authorization: `Bearer ${tokens.marcel}` },
    });
    expect(tree.status).toBe(200);
  });
});

describe('a repo moved to another host', () => {
  it('asks before taking a different history, and refuses an empty one', async () => {
    const old = await newRemote('moving');
    const repo = await ok<RepoInfo>('marcel', 'POST', '/repos', { url: old, auth_kind: 'none' });
    await ok('marcel', 'POST', `/repos/${repo.id}/verify`);
    const vault = await ok<VaultInfo>('marcel', 'POST', '/vaults', { name: 'Moving' });
    const mount = (await ok<VaultInfo>('marcel', 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id })).mounts[0]!
      .id;
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'a.md', content: b64('a\n') }],
    });
    await save('marcel', mount);
    const moveTo = async (url: string) => ok('marcel', 'PATCH', `/repos/${repo.id}`, { url });

    // An empty repo: no override.
    await moveTo(await newRemote('moving-empty'));
    const empty = await call<{ error: string }>('marcel', 'POST', `/repos/${repo.id}/verify`, { accept_history: true });
    expect(empty.status).toBe(409);
    expect(empty.json.error).toBe('history_missing');

    // A different history: refused, nothing syncs, until an owner takes it.
    const other = await newRemote('moving-other');
    await rewriteRemote(other, { 'b.md': 'b\n' });
    await moveTo(other);
    const mismatch = await call<{ error: string }>('marcel', 'POST', `/repos/${repo.id}/verify`);
    expect(mismatch.json.error).toBe('history_mismatch');
    expect((await call<{ error: string }>('marcel', 'GET', `/mounts/${mount}/tree`)).json.error).toBe(
      'repo_unverified',
    );
    const taken = await ok<RepoInfo>('marcel', 'POST', `/repos/${repo.id}/verify`, { accept_history: true });
    expect(taken.state).toBe('ok');
    expect(taken.state_detail).toMatch(/^history replaced/);
    expect((await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`)).files.map((f) => f.path)).toEqual([
      'b.md',
    ]);

    // A proper move, the history pushed to the new host: no question.
    const mirror = await newRemote('moving-mirror');
    const current = (await git(['rev-parse', 'main'], { cwd: other })).stdout.toString().trim();
    await git(['push', '--quiet', mirror, 'main'], { cwd: other });
    await moveTo(mirror);
    expect((await ok<RepoInfo>('marcel', 'POST', `/repos/${repo.id}/verify`)).state).toBe('ok');
    expect((await ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`)).files.map((f) => f.path)).toEqual([
      'b.md',
    ]);
    expect((await git(['rev-parse', 'main'], { cwd: mirror })).stdout.toString().trim()).toBe(current);
  });
});

describe('sessions', () => {
  it('lists my devices and ends one of them, never someone else’s', async () => {
    const phone = await ok<{ token: string }>(null, 'POST', '/login', {
      username: 'anna',
      password: 'anna-password-1',
      device_name: 'Anna’s phone',
    });
    tokens.annaPhone = phone.token;
    const list = await ok<SessionInfo[]>('anna', 'GET', '/sessions');
    expect(list.map((s) => [s.device_name, s.current]).sort()).toEqual([
      ['Anna’s phone', false],
      ['test', true],
    ]);
    const id = list.find((s) => s.device_name === 'Anna’s phone')!.id;
    expect((await call('marcel', 'DELETE', `/sessions/${id}`)).status).toBe(404);
    expect((await call('annaPhone', 'GET', '/me')).status).toBe(200);

    await ok('anna', 'DELETE', `/sessions/${id}`);
    expect((await call('annaPhone', 'GET', '/me')).status).toBe(401);
    expect((await ok<SessionInfo[]>('anna', 'GET', '/sessions')).map((s) => s.device_name)).toEqual(['test']);
  });

  it('ends every other session of the account when the password changes', async () => {
    const lost = await ok<{ token: string }>(null, 'POST', '/login', {
      username: 'anna',
      password: 'anna-password-1',
      device_name: 'Anna’s lost phone',
    });
    tokens.annaLost = lost.token;
    const change = (current: string, next: string) =>
      call('anna', 'PATCH', '/me', { password: { current, new: next } });
    expect((await change('wrong-password', 'anna-password-2')).status).toBe(403);
    expect((await call('annaLost', 'GET', '/me')).status).toBe(200);

    expect((await change('anna-password-1', 'anna-password-2')).status).toBe(200);
    expect((await call('annaLost', 'GET', '/me')).status).toBe(401);
    expect((await ok<SessionInfo[]>('anna', 'GET', '/sessions')).map((s) => s.device_name)).toEqual(['test']);
    expect((await change('anna-password-2', 'anna-password-1')).status).toBe(200);
  });

  it('gives existing sessions an id when the schema moves to version 2', async () => {
    const file = join(root, 'v1.sqlite');
    const v1 = new DatabaseSync(file);
    v1.exec('CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1);');
    v1.exec(`CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER, device_name TEXT,
      created_at TEXT, last_used_at TEXT, expires_at TEXT); PRAGMA user_version = 1;`);
    v1.exec("INSERT INTO sessions VALUES ('h1', 1, 'laptop', 'a', 'a', 'z'), ('h2', 1, 'phone', 'b', 'b', 'z')");
    v1.close();
    // This schema is only the part version 2 touches; later versions need the rest.
    const migrated = new Db(file, 2);
    expect(migrated.all('SELECT id, token_hash, device_name FROM sessions ORDER BY id')).toEqual([
      { id: 1, token_hash: 'h1', device_name: 'laptop' },
      { id: 2, token_hash: 'h2', device_name: 'phone' },
    ]);
    migrated.close();
  });

  it('keeps every row when the schema moves to version 5, and never hands an id out twice after', async () => {
    const file = join(root, 'v4.sqlite');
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
    // Indexes and constraints came along.
    expect(() =>
      migrated.run(
        "INSERT INTO users (username, password_hash, author_name, author_email, created_at) VALUES ('ANNA', 'h', 'x', 'x', 't')",
      ),
    ).toThrow(/UNIQUE/);
    expect(() => migrated.run("INSERT INTO mounts (vault_id, kind, repo_id) VALUES (1, 'root', 1)")).toThrow(/UNIQUE/);
    // New ids start well past every id that may still be in use on a device.
    expect(migrated.run("INSERT INTO vaults (user_id, name) VALUES (1, 'New')").id).toBe(1003);
    expect(migrated.all("SELECT seq FROM sqlite_sequence WHERE name = 'mounts'")).toEqual([{ seq: 1002 }]);
    // Deleting the newest mount cascades as before, and its id is not handed out again.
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
  it('changes the alert step, co-owners and the key, and disconnects only an unshared repo', async () => {
    const remote = await newRemote('managed');
    const repo = await ok<RepoInfo>('marcel', 'POST', '/repos', { url: remote, auth_kind: 'none' });
    await ok('marcel', 'POST', `/repos/${repo.id}/verify`);
    const vault = await ok<VaultInfo>('marcel', 'POST', '/vaults', { name: 'Managed' });
    const mount = (await ok<VaultInfo>('marcel', 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id })).mounts[0]!
      .id;
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Shared/a.md', content: b64('a\n') }],
    });
    const subject = async () =>
      (await git(['log', '-1', '--format=%s', 'main'], { cwd: remote })).stdout.toString().trim();
    await save('marcel', mount);
    expect(await subject()).toBe('Initial import');
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Shared/b.md', content: b64('b\n') }],
    });
    await save('marcel', mount);
    expect(await subject()).toBe('marcel: saved 1 file via Vault Colab');

    const step = 5 * 1024 ** 3;
    expect(
      (await ok<RepoInfo>('marcel', 'PATCH', `/repos/${repo.id}`, { size_alert_step: step })).size_alert_step,
    ).toBe(step);
    expect((await ok<RepoInfo>('marcel', 'POST', `/repos/${repo.id}/owners`, { username: 'anna' })).owners).toEqual([
      'anna',
      'marcel',
    ]);
    expect((await ok<RepoInfo>('anna', 'DELETE', `/repos/${repo.id}/owners/anna`)).owners).toEqual(['marcel']);
    expect((await call('marcel', 'DELETE', `/repos/${repo.id}/owners/marcel`)).status).toBe(409);

    const share = await ok<OwnedShareInfo>('marcel', 'POST', '/shares', {
      repo_id: repo.id,
      path: 'Shared',
      recipient: 'anna',
      mode: 'rw',
    });
    const refused = await call<{ error: string }>('marcel', 'DELETE', `/repos/${repo.id}`);
    expect(refused.json.error).toBe('repo_shared');
    await ok('marcel', 'DELETE', `/shares/${share.id}`);
    // What is synced but not saved lives in the clone: saved first, or kept.
    await ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Unsaved.md', content: b64('u\n') }],
    });
    const unsaved = await call<{ error: string }>('marcel', 'DELETE', `/repos/${repo.id}`);
    expect(unsaved.json.error).toBe('unsaved_changes');
    await save('marcel', mount);
    await ok('marcel', 'DELETE', `/repos/${repo.id}`);
    expect((await ok<MeResponse>('marcel', 'GET', '/me')).repos.some((r) => r.id === repo.id)).toBe(false);
  });

  it('refuses an SSH URL whose user or host ssh-keyscan would read as an option', async () => {
    for (const url of ['-fpackage.json:x', 'git@-oProxyCommand=x:vault.git', 'ssh://-fpackage.json/x']) {
      expect((await call('marcel', 'POST', '/repos', { url, auth_kind: 'ssh' })).status).toBe(400);
    }
    const repo = await ok<RepoInfo>('marcel', 'POST', '/repos', {
      url: 'git@git.example.org:m/x.git',
      auth_kind: 'ssh',
    });
    expect((await call('marcel', 'PATCH', `/repos/${repo.id}`, { url: '-fpackage.json:x' })).status).toBe(400);
    await ok('marcel', 'DELETE', `/repos/${repo.id}`);
  });

  it('refuses a Git host on a private address unless the admin allows it', async () => {
    const https = { auth_kind: 'https', username: 'marcel', token: 't' };
    for (const body of [
      { url: 'https://192.168.1.20/marcel/notes.git', ...https },
      { url: 'git@10.0.0.5:marcel/notes.git', auth_kind: 'ssh' },
      { url: 'ssh://git@localhost:2222/marcel/notes.git', auth_kind: 'ssh' },
    ]) {
      const r = await call<{ error: string }>('marcel', 'POST', '/repos', body);
      expect(r.status).toBe(400);
      expect(r.json.error).toBe('private_host');
    }
    const repo = await ok<RepoInfo>('marcel', 'POST', '/repos', {
      url: 'git@git.example.org:m/x.git',
      auth_kind: 'ssh',
    });
    expect(
      (await call<{ error: string }>('marcel', 'PATCH', `/repos/${repo.id}`, { url: 'git@[::1]:m/x.git' })).json.error,
    ).toBe('private_host');

    // Allowed: taken, until the admin takes it off the list again; then verify refuses it.
    config.privateGitHosts = ['192.168.1.0/24'];
    try {
      await ok('marcel', 'PATCH', `/repos/${repo.id}`, { url: 'git@192.168.1.20:m/x.git' });
    } finally {
      config.privateGitHosts = undefined;
    }
    const refused = await call<{ error: string; message: string }>('marcel', 'POST', `/repos/${repo.id}/verify`);
    expect(refused.json).toEqual({
      error: 'private_host',
      message: '192.168.1.20 is a private address; the admin can allow it in VAULT_COLAB_PRIVATE_GIT_HOSTS',
    });
    expect((await ok<MeResponse>('marcel', 'GET', '/me')).repos.find((r) => r.id === repo.id)?.state).toBe(
      'unverified',
    );
    await ok('marcel', 'DELETE', `/repos/${repo.id}`);
  });

  it('takes a new URL for a repo without a credential only while local remotes are allowed', async () => {
    const repo = await ok<RepoInfo>('marcel', 'POST', '/repos', {
      url: await newRemote('local-only'),
      auth_kind: 'none',
    });
    config.allowLocalRemotes = false;
    try {
      const clone = join(config.clonesDir, '1.git');
      const r = await call<{ message: string }>('marcel', 'PATCH', `/repos/${repo.id}`, { url: clone });
      expect(r.status).toBe(400);
      expect(r.json.message).toBe('auth_kind none is only for local test remotes');
      // Anything else about it may still change.
      await ok('marcel', 'PATCH', `/repos/${repo.id}`, { size_alert_step: 2 * 1024 ** 3 });
    } finally {
      config.allowLocalRemotes = true;
    }
    await ok('marcel', 'DELETE', `/repos/${repo.id}`);
  });

  it('never sends an HTTPS token to a host it was not given for', async () => {
    const repo = await ok<RepoInfo>('marcel', 'POST', '/repos', {
      url: 'https://git.example.org/marcel/notes.git',
      auth_kind: 'https',
      username: 'marcel',
      token: 'marcels-token',
    });
    await ok('marcel', 'POST', `/repos/${repo.id}/owners`, { username: 'anna' });
    const secret = () =>
      JSON.parse(
        decryptSecret(
          config.masterKey,
          db.get<{ secret_enc: Uint8Array }>('SELECT secret_enc FROM repos WHERE id = ?', repo.id)!.secret_enc,
        ),
      );

    // A co-owner moving it to a server of hers would get marcel's token at the next verify.
    const elsewhere = await call<{ message: string }>('anna', 'PATCH', `/repos/${repo.id}`, {
      url: 'https://evil.example/collect.git',
    });
    expect(elsewhere.status).toBe(400);
    expect(elsewhere.json.message).toMatch(/token again/);
    expect(
      (await call('anna', 'PATCH', `/repos/${repo.id}`, { url: 'https://git.example.org:8443/x.git' })).status,
    ).toBe(400);
    expect(secret()).toEqual({ username: 'marcel', token: 'marcels-token' });

    // Another path on the same host keeps the token; another host with its own token replaces it.
    await ok('anna', 'PATCH', `/repos/${repo.id}`, { url: 'https://git.example.org/marcel/moved.git' });
    expect(secret()).toEqual({ username: 'marcel', token: 'marcels-token' });
    await ok('anna', 'PATCH', `/repos/${repo.id}`, {
      url: 'https://codeberg.example/anna/notes.git',
      username: 'anna',
      token: 'annas-token',
    });
    expect(secret()).toEqual({ username: 'anna', token: 'annas-token' });
    await ok('marcel', 'DELETE', `/repos/${repo.id}`);
  });

  it('rotates an SSH deploy key, which needs verifying again', async () => {
    const repo = await ok<RepoInfo>('marcel', 'POST', '/repos', { url: 'git@host.invalid:x/y.git', auth_kind: 'ssh' });
    const rotated = await ok<RepoInfo>('marcel', 'PATCH', `/repos/${repo.id}`, { rotate_key: true });
    expect(rotated.public_key).toMatch(/^ssh-ed25519 /);
    expect(rotated.public_key).not.toBe(repo.public_key);
    expect(rotated.state).toBe('unverified');
    expect((await call('marcel', 'PATCH', `/repos/${repo.id}`, { url: 'https://host.invalid/x.git' })).status).toBe(
      400,
    );
    const moved = await ok<RepoInfo>('marcel', 'PATCH', `/repos/${repo.id}`, {
      url: 'ssh://git@other.invalid:2222/x.git',
    });
    expect(moved.public_key).toBe(rotated.public_key);
    await ok('marcel', 'DELETE', `/repos/${repo.id}`);
  });
});

describe('admin page', () => {
  it('serves the page without a session, with a strict content security policy', async () => {
    const page = await app.request('/admin');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(await page.text()).toContain('<script type="module" src="/admin/main.js"></script>');
    expect((await app.request('/admin/admin.css')).status).toBe(200);
  });

  it("serves every module of the page, each module's imports among them, and nothing else of the folder", async () => {
    const dir = new URL('../src/admin/', import.meta.url);
    const modules = readdirSync(dir).filter((f) => f.endsWith('.js'));
    expect(modules).toContain('main.js');
    for (const file of modules) {
      const res = await app.request(`/admin/${file}`);
      expect(res.status, file).toBe(200);
      expect(res.headers.get('content-type'), file).toContain('javascript');
      for (const [, imported] of (await res.text()).matchAll(/from '\.\/([\w-]+\.js)'/g)) {
        expect(modules, `${file} imports ${imported}`).toContain(imported);
      }
    }
    expect((await app.request('/admin/tsconfig.json')).status).not.toBe(200);
  });

  it('writes one access log line per request, without bodies or headers, and none for health checks', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
    try {
      const logged = createApp(db, { ...config, accessLog: true }).app;
      await logged.request('/healthz');
      await logged.request('/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'marcel', password: 'wrong-password', device_name: 'log test' }),
      });
      await logged.request('/me', { headers: { authorization: `Bearer ${tokens.marcel}` } });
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

  it('lists invites, sessions, vaults, repos and shares for the admin only, without secrets', async () => {
    for (const path of ['/admin/invites', '/admin/sessions', '/admin/overview', '/admin/users']) {
      expect((await call('anna', 'GET', path)).status, path).toBe(403);
    }
    const invites = await ok<{ used_by: string | null }[]>('admin', 'GET', '/admin/invites');
    expect(invites.some((i) => i.used_by === 'anna')).toBe(true);
    expect(JSON.stringify(invites)).not.toMatch(/token/);

    const sessions = await ok<{ id: number; username: string; current: boolean }[]>('admin', 'GET', '/admin/sessions');
    expect(sessions.filter((s) => s.current).map((s) => s.username)).toEqual(['admin']);
    expect(JSON.stringify(sessions)).not.toMatch(/token_hash/);

    const overview = await ok<{
      vaults: { username: string; name: string; shared_folders: number }[];
      repos: Record<string, unknown>[];
      shares: unknown[];
    }>('admin', 'GET', '/admin/overview');
    expect(overview.vaults.length).toBeGreaterThan(0);
    // Anna's mount of the revoked share stays until her next sync cleans it up; it is not a shared folder.
    expect(db.get('SELECT 1 AS x FROM mounts WHERE id = ?', annaTrip)).toBeDefined();
    expect(overview.vaults.find((v) => v.username === 'anna' && v.name === 'Travel')?.shared_folders).toBe(0);
    expect(overview.shares.length).toBeGreaterThan(0);
    expect(overview.repos[0]).not.toHaveProperty('public_key');
    expect(JSON.stringify(overview)).not.toMatch(/secret/);

    // Ending someone's session logs that device out.
    const extra = await ok<{ token: string }>(null, 'POST', '/login', {
      username: 'marcel',
      password: 'marcel-password',
      device_name: 'to be ended',
    });
    tokens.marcelExtra = extra.token;
    const target = (await ok<{ id: number; device_name: string }[]>('admin', 'GET', '/admin/sessions')).find(
      (s) => s.device_name === 'to be ended',
    )!;
    await ok('admin', 'DELETE', `/admin/sessions/${target.id}`);
    expect((await call('marcelExtra', 'GET', '/me')).status).toBe(401);
  });
});

describe('file sizes', () => {
  it('reports the limits, and takes one file larger than the per-request budget on its own', async () => {
    const me = await ok<MeResponse>('marcel', 'GET', '/me');
    expect(me.limits).toEqual({
      max_file_bytes: 25 * 1024 * 1024,
      max_commit_bytes: 20 * 1024 * 1024,
      max_changes_per_commit: 50,
    });
    const mib = (n: number, fill: number) => Buffer.alloc(n * 1024 * 1024, fill).toString('base64');
    const commit = (changes: unknown[]) =>
      call<{ error: string }>('marcel', 'POST', `/mounts/${marcelRoot}/changes`, { changes });

    const alone = await commit([{ op: 'create', path: 'Media/photo.png', content: mib(22, 1) }]);
    expect(alone.status).toBe(200);
    const split = await commit([
      { op: 'create', path: 'Media/a.png', content: mib(11, 2) },
      { op: 'create', path: 'Media/b.png', content: mib(11, 3) },
    ]);
    expect([split.status, split.json.error]).toEqual([413, 'commit_too_large']);
    const over = Buffer.alloc(25 * 1024 * 1024 + 1, 4).toString('base64');
    const huge = await commit([{ op: 'create', path: 'Media/video.mp4', content: over }]);
    expect([huge.status, huge.json.error]).toEqual([413, 'file_too_large']);
  });

  it('takes the largest valid commit and refuses a larger body before reading all of it', async () => {
    const mib = (n: number, fill: number) => Buffer.alloc(n * 1024 * 1024, fill).toString('base64');
    const commit = (changes: unknown[]) =>
      call<{ error: string }>('marcel', 'POST', `/mounts/${marcelRoot}/changes`, { changes });
    const largest = await commit([{ op: 'create', path: 'Media/largest.png', content: mib(25, 5) }]);
    expect(largest.status).toBe(200);
    const tooBig = await commit([{ op: 'create', path: 'Media/too big.png', content: mib(26, 6) }]);
    expect([tooBig.status, tooBig.json.error]).toEqual([413, 'body_too_large']);

    // A body of unknown length, sent in chunks: only about the limit is read.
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
      if (who) headers.authorization = `Bearer ${tokens[who]}`;
      const res = await app.request(path, { method: 'POST', headers, body: stream, duplex: 'half' } as RequestInit);
      return { status: res.status, error: ((await res.json()) as { error: string }).error, sent };
    };
    const commitLimit = maxCommitBodyBytes(25 * 1024 * 1024);
    const toCommit = await streamed('marcel', `/mounts/${marcelRoot}/changes`);
    expect([toCommit.status, toCommit.error]).toEqual([413, 'body_too_large']);
    expect(toCommit.sent).toBeLessThan(commitLimit + 1024 * 1024);
    const toLogin = await streamed(null, '/login');
    expect([toLogin.status, toLogin.error]).toEqual([413, 'body_too_large']);
    expect(toLogin.sent).toBeLessThan(1024 * 1024);
    // Without a session, a commit body is not read past the small limit either.
    const anonymous = await streamed(null, `/mounts/${marcelRoot}/changes`);
    expect(anonymous.status).toBe(401);
    expect(anonymous.sent).toBeLessThan(1024 * 1024);
  });

  it('refuses a large body on any other route with 413', async () => {
    const r = await call<{ error: string }>('marcel', 'PATCH', '/me', { author_name: 'x'.repeat(65 * 1024) });
    expect([r.status, r.json.error]).toEqual([413, 'body_too_large']);
    const login = await call<{ error: string }>(null, 'POST', '/login', {
      username: 'marcel',
      password: 'p'.repeat(65 * 1024),
      device_name: 'big',
    });
    expect([login.status, login.json.error]).toEqual([413, 'body_too_large']);
  });

  it('takes the maximum from VAULT_COLAB_MAX_FILE_MB', () => {
    const env = { VAULT_COLAB_MASTER_KEY: Buffer.alloc(32).toString('base64') };
    expect(loadConfig(env).maxFileBytes).toBe(25 * 1024 * 1024);
    expect(loadConfig({ ...env, VAULT_COLAB_MAX_FILE_MB: '100' }).maxFileBytes).toBe(100 * 1024 * 1024);
    for (const bad of ['0', '1.5', 'lots', '4096']) {
      expect(() => loadConfig({ ...env, VAULT_COLAB_MAX_FILE_MB: bad }), bad).toThrow(/VAULT_COLAB_MAX_FILE_MB/);
    }
  });
});

describe("paths in the owner's tree", () => {
  /** A commit whose tree Git would never write from a working tree, made object by object. */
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

  it('leaves out entries that fail the path check, for the owner and for a recipient', async () => {
    const remote = await newRemote('crafted');
    const { escapeSha } = await craftedCommit(remote);
    const repo = await ok<RepoInfo>('marcel', 'POST', '/repos', { url: remote, branch: 'main', auth_kind: 'none' });
    await ok('marcel', 'POST', `/repos/${repo.id}/verify`);

    const own = await ok<VaultInfo>('marcel', 'POST', '/vaults', { name: 'Crafted' });
    const ownRoot = (await ok<VaultInfo>('marcel', 'PUT', `/vaults/${own.id}/root`, { repo_id: repo.id })).mounts[0]!;
    const ownTree = await ok<TreeResponse>('marcel', 'GET', `/mounts/${ownRoot.id}/tree`);
    expect(ownTree.files.map((f) => f.path)).toEqual(['Shared/Note.md']);

    const share = await ok<OwnedShareInfo>('marcel', 'POST', '/shares', {
      repo_id: repo.id,
      path: 'Shared',
      recipient: 'anna',
      mode: 'rw',
    });
    const vault = await ok<VaultInfo>('anna', 'POST', '/vaults', { name: 'From crafted' });
    const mount = await ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, {
      vault_id: vault.id,
      name: 'Shared',
    });
    const tree = await ok<TreeResponse>('anna', 'GET', `/mounts/${mount.id}/tree`);
    expect(tree.files.map((f) => f.path)).toEqual(['Note.md']);
    expect((await call('anna', 'GET', `/mounts/${mount.id}/blob/${escapeSha}`)).status).toBe(404);
  });
});
