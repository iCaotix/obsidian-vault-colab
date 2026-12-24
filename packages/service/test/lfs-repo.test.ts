import { createHash } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodeBlobBatch,
  type FileHistoryResponse,
  type RepoInfo,
  type RestoreResponse,
  type SavedCommitsResponse,
  type TreeResponse,
  type VaultInfo,
} from '@vault-collab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { git } from '../src/git/exec.ts';
import { formatPointer, parsePointer } from '../src/git/lfs.ts';
import { startLfsServer, type TestLfsServer } from './lfs-server.ts';
import { commitTo } from './outside.ts';
import { b64, gitSha, removeRoot, useService } from './service.ts';

// A repo that uses Git LFS (docs/design/git-lfs.md). The host is git-http-backend
// with a small LFS server on the same origin. Devices see and send the content
// of an LFS file, and the host gets pointers and objects.

const s = useService();
let root: string;
let host: TestLfsServer;
let remote: string;
let mount = 0;
let repoId = 0;

const oidOf = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const picture = Buffer.alloc(5000, 1);
const onHost = async (path: string) =>
  (await git(['show', `main:${path}`], { cwd: remote }).catch(() => null))?.stdout ?? null;
const tree = () => s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mount}/tree`);
const blob = async (sha: string) => {
  const res = await s.app.request(`/mounts/${mount}/blob/${sha}`, {
    headers: { authorization: `Bearer ${s.tokens.marcel}` },
  });
  return Buffer.from(await res.arrayBuffer());
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-collab-lfs-host-'));
  remote = join(root, 'notes.git');
  await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  await git(['config', 'http.receivepack', 'true'], { cwd: remote });
  host = await startLfsServer(root);

  // A repo from Obsidian Git with git lfs: a note, and a picture in LFS.
  const work = join(root, 'work');
  await git(['init', '--quiet', '--initial-branch=main', work]);
  const ident = ['-c', 'user.name=O', '-c', 'user.email=o@x'];
  const write = async (path: string, data: Buffer | string) => {
    const sha = (await git(['hash-object', '-w', '--stdin'], { cwd: work, input: data })).stdout.toString().trim();
    await git(['update-index', '--add', '--cacheinfo', `100644,${sha},${path}`], { cwd: work });
  };
  await write('.gitattributes', '*.png filter=lfs diff=lfs merge=lfs -text\n');
  await write('Note.md', '# Note\n');
  await write('pic.png', formatPointer({ oid: oidOf(picture), size: picture.length }));
  host.objects.set(oidOf(picture), picture);
  await git([...ident, 'commit', '--quiet', '-m', 'Initial import'], { cwd: work });
  await git(['push', '--quiet', remote, 'main'], { cwd: work });

  await s.register('marcel');
  const repo = await s.ok<RepoInfo>('marcel', 'POST', '/repos', { url: `${host.url}/notes.git`, auth_kind: 'none' });
  repoId = repo.id;
  await s.ok('marcel', 'POST', `/repos/${repo.id}/verify`);
  const vault = await s.ok<VaultInfo>('marcel', 'POST', '/vaults', { name: 'Pictures' });
  mount = (await s.ok<VaultInfo>('marcel', 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id })).mounts[0]!.id;
}, 30_000);

afterAll(async () => {
  await host.close();
  await removeRoot(root);
});

describe('a repo with Git LFS', () => {
  it('shows the content of a pointer in the tree and in a blob read, also in a group', async () => {
    const { files } = await tree();
    const pic = files.find((f) => f.path === 'pic.png')!;
    expect(pic).toEqual({ path: 'pic.png', sha: gitSha(picture), size: picture.length, mtime: expect.any(Number) });
    expect(await blob(pic.sha)).toEqual(picture);
    const res = await s.app.request(`/mounts/${mount}/blobs?shas=${pic.sha}`, {
      headers: { authorization: `Bearer ${s.tokens.marcel}` },
    });
    expect(decodeBlobBatch(new Uint8Array(await res.arrayBuffer())).get(pic.sha)).toEqual(new Uint8Array(picture));
    // A part of the file, as for a large file in pieces.
    const part = await s.app.request(`/mounts/${mount}/blob/${pic.sha}?offset=10&length=20`, {
      headers: { authorization: `Bearer ${s.tokens.marcel}` },
    });
    expect(Buffer.from(await part.arrayBuffer())).toEqual(picture.subarray(10, 30));
  });

  it('stores a new picture as a pointer, and uploads its object before the save pushes', async () => {
    const photo = Buffer.alloc(3000, 2);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [
        { op: 'create', path: 'photo.png', content: photo.toString('base64') },
        { op: 'create', path: 'Second.md', content: b64('text\n') },
      ],
    });
    const photoSha = (await tree()).files.find((f) => f.path === 'photo.png')!.sha;
    expect(photoSha).toBe(gitSha(photo));
    expect(host.objects.has(oidOf(photo))).toBe(false);
    await s.save('marcel', mount);
    expect(parsePointer((await onHost('photo.png'))!)).toEqual({ oid: oidOf(photo), size: photo.length });
    expect((await onHost('Second.md'))!.toString()).toBe('text\n');
    expect(host.objects.get(oidOf(photo))).toEqual(photo);
  });

  it('updates, renames and deletes LFS files with the shas of their content', async () => {
    const before = (await tree()).files;
    const pic = before.find((f) => f.path === 'pic.png')!;
    const edited = Buffer.alloc(5000, 3);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'update', path: 'pic.png', sha: pic.sha, content: edited.toString('base64') }],
    });
    const now = (await tree()).files.find((f) => f.path === 'pic.png')!;
    expect(now.sha).toBe(gitSha(edited));
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'rename', from_path: 'pic.png', path: 'moved.png', sha: now.sha }],
    });
    const photo = (await tree()).files.find((f) => f.path === 'photo.png')!;
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'delete', path: 'photo.png', sha: photo.sha }],
    });
    const stale = await s.call('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'delete', path: 'moved.png', sha: pic.sha }],
    });
    expect(stale.status).toBe(409);
    await s.save('marcel', mount);
    expect(parsePointer((await onHost('moved.png'))!)).toEqual({ oid: oidOf(edited), size: edited.length });
    expect(await onHost('pic.png')).toBeNull();
    expect(await onHost('photo.png')).toBeNull();
    expect(host.objects.get(oidOf(edited))).toEqual(edited);
  });

  it('stores an uploaded large file as a pointer', async () => {
    const big = Buffer.alloc(2 * 1024 * 1024, 4);
    const sha = gitSha(big);
    const upload = await s.app.request(`/mounts/${mount}/blobs/${sha}?size=${big.length}&offset=0`, {
      method: 'POST',
      headers: { authorization: `Bearer ${s.tokens.marcel}`, 'content-type': 'application/octet-stream' },
      body: big,
    });
    expect(upload.status).toBe(201);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'big.png', blob: sha }],
    });
    expect((await tree()).files.find((f) => f.path === 'big.png')).toEqual({
      path: 'big.png',
      sha,
      size: big.length,
      mtime: expect.any(Number),
    });
    await s.save('marcel', mount);
    expect(parsePointer((await onHost('big.png'))!)).toEqual({ oid: oidOf(big), size: big.length });
    expect(host.objects.get(oidOf(big))?.length).toBe(big.length);
    // The size of the repo includes the LFS objects.
    const repos = (await s.ok<{ repos: RepoInfo[] }>('marcel', 'GET', '/me')).repos;
    expect(repos.find((r) => r.id === repoId)!.size_bytes).toBeGreaterThan(big.length);
  });

  it('uploads the objects of unsaved files with the backup of the working copy', async () => {
    const draft = Buffer.alloc(1500, 5);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'draft.png', content: draft.toString('base64') }],
    });
    await s.parts.repos.backups.run(repoId);
    const work = (await git(['show', 'refs/vault-collab/work:draft.png'], { cwd: remote })).stdout;
    expect(parsePointer(work)).toEqual({ oid: oidOf(draft), size: draft.length });
    expect(host.objects.get(oidOf(draft))).toEqual(draft);
  });

  it('pushes nothing when the upload of an object is not successful', async () => {
    const head = (await git(['rev-parse', 'main'], { cwd: remote })).stdout.toString().trim();
    const late = Buffer.alloc(1200, 7);
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'late.png', content: late.toString('base64') }],
    });
    host.auth = 'Basic not-sent';
    try {
      const refused = await s.call<{ error: string }>('marcel', 'POST', `/mounts/${mount}/save`);
      expect([refused.status, refused.json.error]).toEqual([502, 'no_push']);
      expect((await git(['rev-parse', 'main'], { cwd: remote })).stdout.toString().trim()).toBe(head);
    } finally {
      host.auth = null;
    }
    await s.save('marcel', mount);
    expect(parsePointer((await onHost('late.png'))!)).toEqual({ oid: oidOf(late), size: late.length });
    expect(host.objects.get(oidOf(late))).toEqual(late);
  });

  it('restores an old version, whose object the service gets only then', async () => {
    const [one, two, gone] = [7, 8, 9].map((n) => Buffer.alloc(1000 * n, n)) as [Buffer, Buffer, Buffer];
    const push = (data: Buffer) =>
      commitTo(remote, 'refs/heads/main', [
        ['old.png', formatPointer({ oid: oidOf(data), size: data.length }).toString()],
      ]);
    const missing = await push(gone);
    const commit = await push(one);
    await push(two);
    for (const data of [one, two]) host.objects.set(oidOf(data), data);
    const history = await s.ok<FileHistoryResponse>('marcel', 'GET', `/mounts/${mount}/history?path=old.png`);
    expect(history.versions.map((v) => v.size)).toEqual([8000, 7000, 9000]);
    expect(history.current).toEqual({ sha: gitSha(two), size: 8000 });

    const file = await s.app.request(`/mounts/${mount}/history/${commit}/file?path=old.png`, {
      headers: { authorization: `Bearer ${s.tokens.marcel}` },
    });
    expect(Buffer.from(await file.arrayBuffer())).toEqual(one);
    const restore = (from: string) =>
      s.call<{ error: string }>('marcel', 'POST', `/mounts/${mount}/restore`, {
        files: [{ path: 'old.png', commit: from }],
      });
    expect((await restore(commit)).status).toBe(200);
    expect((await tree()).files.find((f) => f.path === 'old.png')!.sha).toBe(gitSha(one));
    await s.save('marcel', mount);
    expect(parsePointer((await onHost('old.png'))!)).toEqual({ oid: oidOf(one), size: one.length });

    // The LFS server does not have the object. The pointer must not become the content.
    const refused = await restore(missing);
    expect([refused.status, refused.json.error]).toEqual([409, 'lfs_missing']);
    // The save of `one` replaced `gone`.
    const undone = await s.ok<RestoreResponse>('marcel', 'POST', `/mounts/${mount}/undo`, { commit });
    expect(undone).toMatchObject({ changed: 0, kept: ['old.png'] });
    await s.ok('marcel', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'delete', path: 'old.png', sha: gitSha(one) }],
    });
    await s.save('marcel', mount);
  });

  it('gets the objects of a commit from a different Git client', async () => {
    const work = join(root, 'other');
    await git(['clone', '--quiet', remote, work]);
    const other = Buffer.alloc(4000, 6);
    host.objects.set(oidOf(other), other);
    const sha = (
      await git(['hash-object', '-w', '--stdin'], {
        cwd: work,
        input: formatPointer({ oid: oidOf(other), size: other.length }),
      })
    ).stdout
      .toString()
      .trim();
    await git(['update-index', '--add', '--cacheinfo', `100644,${sha},other.png`], { cwd: work });
    await git(['-c', 'user.name=O', '-c', 'user.email=o@x', 'commit', '--quiet', '-m', 'other'], { cwd: work });
    await git(['push', '--quiet', 'origin', 'main'], { cwd: work });
    const f = (await tree()).files.find((x) => x.path === 'other.png')!;
    expect(f).toEqual({ path: 'other.png', sha: gitSha(other), size: other.length, mtime: expect.any(Number) });
    expect(await blob(f.sha)).toEqual(other);
  });
});

describe('the switch for Git LFS', () => {
  let plain = '';
  let plainRepo = 0;
  let plainMount = 0;
  const photo = Buffer.alloc(2500, 8);
  const patch = (body: unknown) => s.call<{ error: string }>('marcel', 'PATCH', `/repos/${plainRepo}`, body);
  const info = async () =>
    (await s.ok<{ repos: RepoInfo[] }>('marcel', 'GET', '/me')).repos.find((r) => r.id === plainRepo)!;

  beforeAll(async () => {
    plain = join(root, 'plain.git');
    await git(['init', '--quiet', '--bare', '--initial-branch=main', plain]);
    await git(['config', 'http.receivepack', 'true'], { cwd: plain });
    const repo = await s.ok<RepoInfo>('marcel', 'POST', '/repos', { url: `${host.url}/plain.git`, auth_kind: 'none' });
    plainRepo = repo.id;
    await s.ok('marcel', 'POST', `/repos/${repo.id}/verify`);
    const vault = await s.ok<VaultInfo>('marcel', 'POST', '/vaults', { name: 'Plain' });
    plainMount = (await s.ok<VaultInfo>('marcel', 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id })).mounts[0]!
      .id;
    await s.ok('marcel', 'POST', `/mounts/${plainMount}/changes`, {
      changes: [
        { op: 'create', path: 'photo.png', content: photo.toString('base64') },
        { op: 'create', path: 'Note.md', content: b64('# Note\n') },
      ],
    });
    await s.save('marcel', plainMount);
  });

  const hostFile = async (path: string) =>
    (await git(['show', `main:${path}`], { cwd: plain }).catch(() => null))?.stdout ?? null;

  it('is off for a repo without LFS lines, and refuses the types that the service merges', async () => {
    expect((await info()).lfs).toBeNull();
    expect((await patch({ lfs_types: ['md'] })).status).toBe(400);
    expect((await patch({ lfs_types: ['p n g'] })).status).toBe(400);
  });

  it('moves the files of the types into LFS as an unsaved change, without a change for the devices', async () => {
    const before = (await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${plainMount}/tree`)).files;
    expect((await patch({ lfs_types: ['PNG', 'pdf'] })).status).toBe(200);
    const after = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${plainMount}/tree`);
    expect(after.files.filter((f) => f.path !== '.gitattributes')).toEqual(before);
    expect(after.unsaved.sort()).toEqual(['.gitattributes', 'photo.png']);
    const unsaved = await s.ok<{ files: { path: string; same_content?: true }[] }>(
      'marcel',
      'GET',
      `/mounts/${plainMount}/unsaved`,
    );
    expect(unsaved.files.find((f) => f.path === 'photo.png')?.same_content).toBe(true);
    expect(unsaved.files.find((f) => f.path === '.gitattributes')?.same_content).toBeUndefined();
    expect((await info()).lfs).toEqual({ types: ['pdf', 'png'], other: [], files: 1, bytes: photo.length });
    await s.save('marcel', plainMount);
    expect((await hostFile('.gitattributes'))!.toString()).toBe(
      '*.pdf filter=lfs diff=lfs merge=lfs -text\n*.png filter=lfs diff=lfs merge=lfs -text\n',
    );
    expect(parsePointer((await hostFile('photo.png'))!)).toEqual({ oid: oidOf(photo), size: photo.length });
    expect(host.objects.get(oidOf(photo))).toEqual(photo);
  });

  it('stays on after the undo of the save that set it to on', async () => {
    const { commits } = await s.ok<SavedCommitsResponse>('marcel', 'GET', `/mounts/${plainMount}/commits`);
    const { commit } = commits.find((c) => c.files.some((f) => f.path === '.gitattributes'))!;
    const undone = await s.ok<RestoreResponse>('marcel', 'POST', `/mounts/${plainMount}/undo`, { commit });
    expect(undone).toMatchObject({ changed: 0, kept: ['.gitattributes'] });
    expect((await info()).lfs?.types).toContain('png');
  });

  it('can be set to off only when no file is in LFS, and moves the files back when a type is removed', async () => {
    const inUse = await patch({ lfs_types: null });
    expect([inUse.status, inUse.json.error]).toEqual([409, 'lfs_in_use']);
    expect((await patch({ lfs_types: ['pdf'] })).status).toBe(200);
    await s.save('marcel', plainMount);
    expect(await hostFile('photo.png')).toEqual(photo);
    expect((await info()).lfs).toEqual({ types: ['pdf'], other: [], files: 0, bytes: 0 });
    expect((await patch({ lfs_types: null })).status).toBe(200);
    await s.save('marcel', plainMount);
    expect(await hostFile('.gitattributes')).toBeNull();
    expect((await info()).lfs).toBeNull();
  });

  it('stays off when the host has no LFS, or when the repo has a .lfsconfig', async () => {
    await s.ok('marcel', 'POST', `/mounts/${plainMount}/changes`, {
      changes: [{ op: 'create', path: '.lfsconfig', content: b64('[lfs]\n\turl = https://elsewhere.example/lfs\n') }],
    });
    const config = await patch({ lfs_types: ['png'] });
    expect([config.status, config.json.error]).toEqual([409, 'lfs_config']);
    const sha = (await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${plainMount}/tree`)).files.find(
      (f) => f.path === '.lfsconfig',
    )!.sha;
    await s.ok('marcel', 'POST', `/mounts/${plainMount}/changes`, {
      changes: [{ op: 'delete', path: '.lfsconfig', sha }],
    });

    const local = await s.vaultWithRepo('marcel', 'Local');
    await s.ok('marcel', 'POST', `/mounts/${local.mount}/changes`, {
      changes: [{ op: 'create', path: 'a.md', content: b64('a\n') }],
    });
    const refused = await s.call<{ error: string }>('marcel', 'PATCH', `/repos/${local.repo.id}`, {
      lfs_types: ['png'],
    });
    expect([refused.status, refused.json.error]).toEqual([502, 'lfs_unsupported']);
  });
});
