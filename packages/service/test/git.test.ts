import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConflictError, commitChanges, KeyedMutex } from '../src/git/commit.ts';
import { GitError, git, gitStream } from '../src/git/exec.ts';
import { BareRepo, PushRejectedError } from '../src/git/repo.ts';
import { parseSshTarget } from '../src/git/ssh.ts';

const enc = new TextEncoder();
const anna = { name: 'Anna', email: 'anna@users.noreply.example' };
const marcel = { name: 'Marcel', email: 'marcel@users.noreply.example' };
const service = { name: 'Vault Collab', email: 'noreply@example' };

let root: string;
let remote: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-collab-test-'));
  remote = join(root, 'remote.git');
  await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function cloneAs(name: string): Promise<BareRepo> {
  return BareRepo.clone(remote, join(root, `${name}.git`), 'main', { kind: 'none' });
}

async function remoteLog(format: string): Promise<string> {
  return (await git(['log', '-1', `--format=${format}`, 'main'], { cwd: remote })).stdout.toString().trim();
}

describe('BareRepo and commitChanges', () => {
  it('starts from an empty repo, and records the author and the committer separately', async () => {
    const repo = await cloneAs('svc');
    expect(await repo.head()).toBeNull();

    const head = await commitChanges(repo, {
      changes: [
        { op: 'create', path: 'Projects/Trip/Packing.md', content: enc.encode('- tent\n') },
        { op: 'create', path: 'Inbox.md', content: enc.encode('hello\n') },
      ],
      author: marcel,
      committer: service,
      message: 'Initial import',
    });

    expect(await remoteLog('%H')).toBe(head);
    expect(await remoteLog('%an <%ae>|%cn <%ce>|%s')).toBe(
      'Marcel <marcel@users.noreply.example>|Vault Collab <noreply@example>|Initial import',
    );

    const trip = await repo.listTree(head, 'Projects/Trip/');
    expect(trip.map((e) => e.path)).toEqual(['Projects/Trip/Packing.md']);
    expect((await repo.readBlob(trip[0]!.sha)).toString()).toBe('- tent\n');
    expect(await repo.listTree(head)).toHaveLength(2);
  });

  it('rejects a change with an expected sha that is out of date', async () => {
    const repo = await cloneAs('svc');
    const head = await commitChanges(repo, {
      changes: [{ op: 'create', path: 'a.md', content: enc.encode('one\n') }],
      author: marcel,
      committer: service,
      message: 'one',
    });
    const [entry] = await repo.listTree(head);

    await commitChanges(repo, {
      changes: [{ op: 'update', path: 'a.md', sha: entry!.sha, content: enc.encode('two\n') }],
      author: marcel,
      committer: service,
      message: 'two',
    });

    const stale = commitChanges(repo, {
      changes: [{ op: 'update', path: 'a.md', sha: entry!.sha, content: enc.encode('three\n') }],
      author: anna,
      committer: service,
      message: 'three',
    });
    await expect(stale).rejects.toBeInstanceOf(ConflictError);
    await expect(stale).rejects.toMatchObject({ paths: ['a.md'] });

    const create = commitChanges(repo, {
      changes: [{ op: 'create', path: 'a.md', content: enc.encode('x\n') }],
      author: anna,
      committer: service,
      message: 'x',
    });
    await expect(create).rejects.toMatchObject({ paths: ['a.md'] });
  });

  it('finds a rejected push that is not a fast-forward, and makes the commit again on the new head', async () => {
    const svc = await cloneAs('svc');
    const other = await cloneAs('other');
    await commitChanges(svc, {
      changes: [
        { op: 'create', path: 'a.md', content: enc.encode('a\n') },
        { op: 'create', path: 'b.md', content: enc.encode('b\n') },
      ],
      author: marcel,
      committer: service,
      message: 'base',
    });

    // A push of a commit that is out of date is not possible.
    const staleParent = await svc.head();
    await commitChanges(other, {
      changes: [{ op: 'create', path: 'c.md', content: enc.encode('c\n') }],
      author: marcel,
      committer: marcel,
      message: 'from another client',
    });
    const stale = await svc.buildCommit({
      parent: staleParent,
      changes: [{ op: 'upsert', path: 'd.md', content: enc.encode('d\n') }],
      author: anna,
      committer: service,
      message: 'stale',
    });
    await expect(svc.push(stale)).rejects.toBeInstanceOf(PushRejectedError);

    // If the branch changes between the commit and the push, the code fetches and tries again.
    const bHead = await svc.fetch();
    const bSha = (await svc.entriesAt(bHead!, ['b.md'])).get('b.md')!.sha;
    let raced = false;
    const head = await commitChanges(svc, {
      changes: [{ op: 'update', path: 'b.md', sha: bSha, content: enc.encode('b by anna\n') }],
      author: anna,
      committer: service,
      message: 'Anna: 1 file via Vault Collab',
      beforePush: async (attempt) => {
        if (attempt === 1) {
          raced = true;
          await commitChanges(other, {
            changes: [{ op: 'create', path: 'e.md', content: enc.encode('e\n') }],
            author: marcel,
            committer: marcel,
            message: 'race',
          });
        }
      },
    });
    expect(raced).toBe(true);
    expect(await remoteLog('%H')).toBe(head);
    const files = (await svc.listTree(head)).map((e) => e.path).sort();
    expect(files).toEqual(['a.md', 'b.md', 'c.md', 'e.md']);
    expect(await remoteLog('%an|%cn')).toBe('Anna|Vault Collab');
  });

  it('keeps the blob in a rename, and deletes files', async () => {
    const repo = await cloneAs('svc');
    const h1 = await commitChanges(repo, {
      changes: [
        { op: 'create', path: 'Old.md', content: enc.encode('same\n') },
        { op: 'create', path: 'Draft.md', content: enc.encode('draft\n') },
      ],
      author: marcel,
      committer: service,
      message: 'one',
    });
    const before = await repo.entriesAt(h1, ['Old.md', 'Draft.md']);
    const h2 = await commitChanges(repo, {
      changes: [
        { op: 'rename', fromPath: 'Old.md', path: 'New.md', sha: before.get('Old.md')!.sha },
        { op: 'delete', path: 'Draft.md', sha: before.get('Draft.md')!.sha },
      ],
      author: marcel,
      committer: service,
      message: 'two',
    });
    const after = await repo.listTree(h2);
    expect(after.map((e) => e.path)).toEqual(['New.md']);
    expect(after[0]!.sha).toBe(before.get('Old.md')!.sha);
    expect(await repo.isAncestor(h1, h2)).toBe(true);
    expect(await repo.isAncestor('deadbeef'.repeat(5), h2)).toBe(false);
    expect(await repo.packedSize()).toBeGreaterThan(0);
  });

  it('finds a similar file as a rename only when no added or deleted file is large', async () => {
    const repo = await cloneAs('svc');
    const commit = (changes: Parameters<typeof commitChanges>[1]['changes']) =>
      commitChanges(repo, { changes, author: marcel, committer: service, message: 'm' });
    const text = (n: number, tail: string) => enc.encode(`${'line of the note\n'.repeat(n)}${tail}\n`);
    const shaOf = async (head: string, path: string) => (await repo.entriesAt(head, [path])).get(path)!.sha;
    const replace = async (head: string, from: string, to: string, content: Uint8Array) =>
      commit([
        { op: 'delete', path: from, sha: await shaOf(head, from) },
        { op: 'create', path: to, content },
      ]);

    const h1 = await commit([{ op: 'create', path: 'a.md', content: text(100, 'one') }]);
    const h2 = await replace(h1, 'a.md', 'b.md', text(100, 'two'));
    expect(await repo.renames(h1, h2)).toEqual(new Map([['b.md', 'a.md']]));

    const big = 70_000;
    const h3 = await commit([{ op: 'create', path: 'big.md', content: text(big, 'one') }]);
    const h4 = await replace(h3, 'big.md', 'big2.md', text(big, 'two'));
    expect(await repo.renames(h3, h4)).toEqual(new Map());

    const h5 = await commit([
      { op: 'rename', fromPath: 'big2.md', path: 'moved.md', sha: await shaOf(h4, 'big2.md') },
      { op: 'delete', path: 'b.md', sha: await shaOf(h4, 'b.md') },
      { op: 'create', path: 'c.md', content: text(100, 'three') },
    ]);
    expect(await repo.renames(h4, h5)).toEqual(new Map([['moved.md', 'big2.md']]));
  });

  it('makes sure that there is write access, with a probe ref that it removes', async () => {
    const repo = await cloneAs('svc');
    await repo.probePush('refs/vault-collab/probe');
    const { stdout } = await git(['for-each-ref'], { cwd: remote });
    expect(stdout.toString()).toBe('');
  });
});

describe('gitStream', () => {
  const read = async (sha: string) => {
    const parts: Buffer[] = [];
    for await (const part of gitStream(['cat-file', 'blob', sha], { cwd: remote })) parts.push(part as Buffer);
    return Buffer.concat(parts);
  };

  it('gives the output of git, and an error when git has an error before its first byte', async () => {
    const sha = (await git(['hash-object', '-w', '--stdin'], { cwd: remote, input: 'content' })).stdout
      .toString()
      .trim();
    expect((await read(sha)).toString()).toBe('content');
    await expect(read('1'.repeat(40))).rejects.toBeInstanceOf(GitError);
  });
});

describe('KeyedMutex', () => {
  it('runs the work for one key in exact sequence', async () => {
    const mutex = new KeyedMutex();
    const log: string[] = [];
    const slow = mutex.run('r', async () => {
      log.push('a-start');
      await new Promise((r) => setTimeout(r, 30));
      log.push('a-end');
    });
    const fast = mutex.run('r', async () => {
      log.push('b');
    });
    await Promise.all([slow, fast]);
    expect(log).toEqual(['a-start', 'a-end', 'b']);
  });
});

describe('parseSshTarget', () => {
  it.each([
    ['ssh://git@git.example.invalid:2222/owner/vault.git', { host: 'git.example.invalid', port: 2222 }],
    ['git@github.com:anna/vault.git', { host: 'github.com', port: 22 }],
    ['https://github.com/anna/vault.git', null],
    ['git@[::1]:anna/vault.git', { host: '::1', port: 22 }],
    ['[git.example.invalid:2222]:anna/vault.git', { host: 'git.example.invalid', port: 2222 }],
    ['git@[nonsense]:anna/vault.git', null],
    // ssh-keyscan and ssh read these as options. The code rejects them, as git does.
    ['-fpackage.json:x', null],
    ['git@-oProxyCommand=x:vault.git', null],
    ['-oProxyCommand=x@host:vault.git', null],
    ['ssh://-fpackage.json/x', null],
    ['ssh://-oProxyCommand=x@host/x', null],
    ['ssh://[bad', null],
  ])('%s', (url, expected) => {
    expect(parseSshTarget(url)).toEqual(expected);
  });
});
