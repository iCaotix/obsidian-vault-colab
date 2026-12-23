import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  formatPointer,
  hasObject,
  LfsClient,
  LfsError,
  lfsEndpoint,
  objectPath,
  parsePointer,
  storeObject,
} from '../src/git/lfs.ts';
import { startLfsServer, type TestLfsServer } from './lfs-server.ts';
import { removeRoot } from './service.ts';

const oidOf = (data: Buffer) => createHash('sha256').update(data).digest('hex');

let root: string;
let server: TestLfsServer;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-collab-lfs-'));
  server = await startLfsServer();
});

afterAll(async () => {
  await server.close();
  await removeRoot(root);
});

describe('LFS pointers', () => {
  it('reads and writes the format of the specification', () => {
    const o = { oid: 'a'.repeat(64), size: 12345 };
    const pointer = formatPointer(o);
    expect(pointer.toString()).toBe(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 12345\n`,
    );
    expect(parsePointer(pointer)).toEqual(o);
  });

  it('does not take a file that only looks like a pointer', () => {
    expect(
      parsePointer(Buffer.from('version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 1\n')),
    ).toBeNull();
    expect(
      parsePointer(Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\n`)),
    ).toBeNull();
    expect(parsePointer(Buffer.from('# A note\n'))).toBeNull();
    expect(parsePointer(Buffer.alloc(2000, 'x'))).toBeNull();
  });
});

describe('the object store', () => {
  it('stores an object under its oid, and refuses data with a different oid', async () => {
    const git = join(root, 'store.git');
    const data = Buffer.from('a picture\n');
    const stored = await storeObject(git, Readable.from([data]));
    expect(stored).toEqual({ oid: oidOf(data), size: data.length });
    expect(await readFile(objectPath(git, stored.oid))).toEqual(data);
    expect(await hasObject(git, stored)).toBe(true);
    await expect(storeObject(git, Readable.from([Buffer.from('other')]), stored)).rejects.toThrow(LfsError);
  });
});

describe('the batch API', () => {
  const client = (s = server) =>
    new LfsClient(
      { href: `${s.url}/repo.git/info/lfs`, header: { Authorization: 'Basic token' } },
      {
        hostProblem: async () => null,
      },
    );

  it('uploads only the objects that the server does not have, and downloads them into a different clone', async () => {
    server.auth = 'Basic token';
    const from = join(root, 'from.git');
    const to = join(root, 'to.git');
    const data = Buffer.alloc(300_000, 7);
    const o = await storeObject(from, Readable.from([data]));
    await client().upload(from, [o]);
    expect(server.puts).toBe(1);
    await client().upload(from, [o]);
    expect(server.puts).toBe(1);
    await client().download(to, [o]);
    expect(await readFile(objectPath(to, o.oid))).toEqual(data);
    server.auth = null;
  });

  it('gives an error for an object that the server does not have', async () => {
    await expect(client().download(join(root, 'none.git'), [{ oid: 'b'.repeat(64), size: 3 }])).rejects.toThrow(
      /does not have/,
    );
  });

  it('checks the host of each URL in a batch answer, and follows no redirect', async () => {
    const git = join(root, 'checked.git');
    const data = Buffer.from('secret\n');
    server.objects.set(oidOf(data), data);
    const o = { oid: oidOf(data), size: data.length };
    server.objectOrigin = 'http://storage.invalid';
    const checked = new LfsClient(
      { href: `${server.url}/repo.git/info/lfs`, header: {} },
      {
        hostProblem: async (host) => (host === 'storage.invalid' ? 'storage.invalid is a private address' : null),
      },
    );
    await expect(checked.download(git, [o])).rejects.toThrow(/private address/);
    server.objectOrigin = null;
    server.redirectTo = 'http://127.0.0.1:1/elsewhere';
    await expect(client().download(git, [o])).rejects.toThrow(/redirect/);
    server.redirectTo = null;
  });

  it('makes sure that a server has LFS', async () => {
    await client().probe();
    const noLfs = new LfsClient({ href: `${server.url}/nothing`, header: {} }, { hostProblem: async () => null });
    await expect(noLfs.probe()).rejects.toThrow(/answered 404/);
  });
});

describe('the LFS endpoint', () => {
  const noSsh = async () => {
    throw new Error('no ssh');
  };

  it('adds .git/info/lfs to an HTTPS URL, with the token of the repo', async () => {
    const auth = { kind: 'https' as const, username: 'x', token: 't' };
    const basic = `Basic ${Buffer.from('x:t').toString('base64')}`;
    expect(await lfsEndpoint('https://host/o/r', auth, 'download', noSsh)).toEqual({
      href: 'https://host/o/r.git/info/lfs',
      header: { Authorization: basic },
    });
    expect((await lfsEndpoint('https://host/o/r.git', auth, 'upload', noSsh)).href).toBe(
      'https://host/o/r.git/info/lfs',
    );
  });

  it('asks git-lfs-authenticate on the host for an SSH URL', async () => {
    const calls: (readonly string[])[] = [];
    const ssh = async (args: readonly string[]) => {
      calls.push(args);
      return JSON.stringify({ href: 'https://host/o/r.git/info/lfs/', header: { Authorization: 'RemoteAuth x' } });
    };
    const auth = { kind: 'ssh' as const, privateKey: 'k', knownHosts: 'h' };
    expect(await lfsEndpoint('git@host:o/r.git', auth, 'upload', ssh)).toEqual({
      href: 'https://host/o/r.git/info/lfs',
      header: { Authorization: 'RemoteAuth x' },
    });
    await lfsEndpoint('ssh://git@host:2222/o/r.git', auth, 'download', ssh);
    expect(calls).toEqual([
      ['-p', '22', 'git@host', "git-lfs-authenticate 'o/r.git' upload"],
      ['-p', '2222', 'git@host', "git-lfs-authenticate 'o/r.git' download"],
    ]);
  });
});
