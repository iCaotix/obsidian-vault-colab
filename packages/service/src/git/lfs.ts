import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { errorText } from '../errors.ts';
import type { RepoAuth } from './auth.ts';

// Git LFS (docs/design/git-lfs.md): the pointer files, the objects in the clone,
// and the batch API with the basic transfer. The service uses the API directly
// and not the git-lfs binary. Thus the token goes only to the host of the repo,
// each URL of a batch answer goes through the check of private addresses, and
// objects stream to the disk and from it.

export interface LfsObject {
  /** SHA-256 of the content, in hex. */
  oid: string;
  size: number;
}

const POINTER_VERSION = 'version https://git-lfs.github.com/spec/v1';
/** The specification: a pointer file is smaller than 1024 bytes. */
export const POINTER_MAX_BYTES = 1024;

/** Null if the data is not a pointer of the LFS specification. */
export function parsePointer(data: Uint8Array): LfsObject | null {
  if (data.byteLength >= POINTER_MAX_BYTES) return null;
  const text = Buffer.from(data).toString('utf8');
  const lines = text.split('\n');
  if (lines[0] !== POINTER_VERSION || lines.at(-1) !== '') return null;
  const oid = lines.find((l) => l.startsWith('oid sha256:'))?.slice('oid sha256:'.length);
  const size = lines.find((l) => l.startsWith('size '))?.slice('size '.length);
  if (!oid || !/^[0-9a-f]{64}$/.test(oid) || !size || !/^\d{1,15}$/.test(size)) return null;
  return { oid, size: Number(size) };
}

/** The keys after `version` are in alphabetical order, as the specification tells. */
export function formatPointer(o: LfsObject): Buffer {
  return Buffer.from(`${POINTER_VERSION}\noid sha256:${o.oid}\nsize ${o.size}\n`);
}

/** The same layout as that of git lfs: `lfs/objects/<aa>/<bb>/<oid>` in the Git directory. */
export function objectPath(gitDir: string, oid: string): string {
  return join(gitDir, 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
}

export async function hasObject(gitDir: string, o: LfsObject): Promise<boolean> {
  return (await stat(objectPath(gitDir, o.oid)).catch(() => null))?.size === o.size;
}

/**
 * Streams the data into the object store. Returns its oid and size. With
 * `expected`, the data must have that oid and size. If not, nothing is stored.
 */
export async function storeObject(gitDir: string, data: Readable, expected?: LfsObject): Promise<LfsObject> {
  const tmp = join(gitDir, 'lfs', 'tmp', randomUUID());
  await mkdir(dirname(tmp), { recursive: true });
  const hash = createHash('sha256');
  let size = 0;
  const count = new Transform({
    transform(chunk: Buffer, _enc, done) {
      hash.update(chunk);
      size += chunk.length;
      done(null, chunk);
    },
  });
  try {
    await pipeline(data, count, createWriteStream(tmp));
    const stored = { oid: hash.digest('hex'), size };
    if (expected && (expected.oid !== stored.oid || expected.size !== stored.size)) {
      throw new LfsError(`the object ${expected.oid} has different content`);
    }
    const path = objectPath(gitDir, stored.oid);
    await mkdir(dirname(path), { recursive: true });
    await rename(tmp, path);
    return stored;
  } finally {
    await rm(tmp, { force: true });
  }
}

export class LfsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LfsError';
  }
}

export interface LfsEndpoint {
  href: string;
  header: Record<string, string>;
}

/** The URL of a repo with SSH: `ssh://[user@]host[:port]/path` or `[user@]host:path`. */
function sshParts(url: string): { user: string | null; host: string; port: number; path: string } | null {
  if (url.startsWith('ssh://')) {
    const u = new URL(url);
    return {
      user: u.username ? decodeURIComponent(u.username) : null,
      host: u.hostname.replace(/^\[|\]$/g, ''),
      port: u.port ? Number(u.port) : 22,
      path: decodeURIComponent(u.pathname).replace(/^\//, ''),
    };
  }
  const scp = /^(?:([^@/[\]]+)@)?([^:/[\]]+):(.+)$/.exec(url);
  return scp ? { user: scp[1] ?? null, host: scp[2]!, port: 22, path: scp[3]! } : null;
}

export type SshRunner = (args: readonly string[]) => Promise<string>;

/**
 * With HTTPS, the endpoint is the URL of the repo with `.git/info/lfs`, and the
 * token of the repo. With SSH, `git-lfs-authenticate` on the host gives the
 * endpoint and its header. `ssh` runs the ssh command with the deploy key.
 */
export async function lfsEndpoint(
  url: string,
  auth: RepoAuth,
  operation: 'download' | 'upload',
  ssh: SshRunner,
): Promise<LfsEndpoint> {
  if (auth.kind === 'ssh') {
    const p = sshParts(url);
    if (!p || p.host.startsWith('-') || p.user?.startsWith('-')) throw new LfsError(`${url} is not an SSH URL`);
    const target = p.user ? `${p.user}@${p.host}` : p.host;
    const out = await ssh(['-p', String(p.port), target, `git-lfs-authenticate ${shellWord(p.path)} ${operation}`]);
    const answer = JSON.parse(out) as { href?: string; header?: Record<string, string> };
    if (!answer.href) throw new LfsError('git-lfs-authenticate gave no endpoint');
    return { href: answer.href.replace(/\/$/, ''), header: answer.header ?? {} };
  }
  const base = url.replace(/\/$/, '');
  const href = base.endsWith('.git') ? `${base}/info/lfs` : `${base}.git/info/lfs`;
  const header: Record<string, string> = {};
  if (auth.kind === 'https') {
    header.Authorization = `Basic ${Buffer.from(`${auth.username}:${auth.token}`).toString('base64')}`;
  }
  return { href, header };
}

function shellWord(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

interface BatchAction {
  href: string;
  header?: Record<string, string>;
}

interface BatchObject {
  oid: string;
  size: number;
  actions?: { download?: BatchAction; upload?: BatchAction; verify?: BatchAction };
  error?: { code: number; message: string };
}

export interface LfsClientOptions {
  /** The reason to reject the host of a URL, or null. It is the check of private addresses. */
  hostProblem: (host: string) => Promise<string | null>;
}

const MEDIA = 'application/vnd.git-lfs+json';

/** The batch API with the basic transfer (https://github.com/git-lfs/git-lfs/blob/main/docs/api/batch.md). */
export class LfsClient {
  private readonly endpoint: LfsEndpoint;
  private readonly opts: LfsClientOptions;

  constructor(endpoint: LfsEndpoint, opts: LfsClientOptions) {
    this.endpoint = endpoint;
    this.opts = opts;
  }

  async batch(operation: 'download' | 'upload', objects: readonly LfsObject[]): Promise<BatchObject[]> {
    const res = await this.request(`${this.endpoint.href}/objects/batch`, {
      method: 'POST',
      headers: { ...this.endpoint.header, accept: MEDIA, 'content-type': MEDIA },
      body: JSON.stringify({
        operation,
        transfers: ['basic'],
        objects: objects.map((o) => ({ oid: o.oid, size: o.size })),
        hash_algo: 'sha256',
      }),
    });
    if (!res.ok) throw new LfsError(`the LFS server answered ${res.status} to the batch request: ${await text(res)}`);
    const answer = (await res.json()) as { transfer?: string; objects?: BatchObject[] };
    if (answer.transfer && answer.transfer !== 'basic') throw new LfsError(`the LFS server uses ${answer.transfer}`);
    return answer.objects ?? [];
  }

  /** Makes sure that the server has LFS, with a batch request for an object that does not exist. */
  async probe(): Promise<void> {
    await this.batch('download', [{ oid: '0'.repeat(64), size: 1 }]);
  }

  /** Downloads into the object store of `gitDir`, and verifies the oid and the size. */
  async download(gitDir: string, objects: readonly LfsObject[]): Promise<void> {
    const wanted: LfsObject[] = [];
    for (const o of objects) if (!(await hasObject(gitDir, o))) wanted.push(o);
    if (wanted.length === 0) return;
    for (const answer of await this.batch('download', wanted)) {
      const action = answer.actions?.download;
      if (answer.error || !action) {
        throw new LfsError(`the LFS server does not have ${answer.oid}: ${answer.error?.message ?? 'no download'}`);
      }
      const res = await this.request(action.href, { headers: action.header ?? {} });
      if (!res.ok || !res.body) throw new LfsError(`the download of ${answer.oid} answered ${res.status}`);
      const body = Readable.fromWeb(res.body as NodeReadableStream);
      await storeObject(gitDir, body, { oid: answer.oid, size: answer.size });
    }
  }

  /** Uploads from the object store of `gitDir` the objects that the server does not have. */
  async upload(gitDir: string, objects: readonly LfsObject[]): Promise<void> {
    if (objects.length === 0) return;
    for (const answer of await this.batch('upload', objects)) {
      if (answer.error) throw new LfsError(`the LFS server refused ${answer.oid}: ${answer.error.message}`);
      const upload = answer.actions?.upload;
      // Without an upload action, the server already has the object.
      if (!upload) continue;
      const file = objectPath(gitDir, answer.oid);
      const res = await this.request(upload.href, {
        method: 'PUT',
        headers: uploadHeaders(upload.header ?? {}, answer.size),
        body: Readable.toWeb(createReadStream(file)) as ReadableStream,
        duplex: 'half',
      } as RequestInit);
      if (!res.ok) throw new LfsError(`the upload of ${answer.oid} answered ${res.status}: ${await text(res)}`);
      const verify = answer.actions?.verify;
      if (verify) {
        const v = await this.request(verify.href, {
          method: 'POST',
          headers: { ...verify.header, accept: MEDIA, 'content-type': MEDIA },
          body: JSON.stringify({ oid: answer.oid, size: answer.size }),
        });
        if (!v.ok) throw new LfsError(`the verify of ${answer.oid} answered ${v.status}`);
      }
    }
  }

  /** No redirects: a redirect can go to a private host without a check. */
  private async request(url: string, init: RequestInit): Promise<Response> {
    if (!URL.canParse(url)) throw new LfsError(`${url} is not an HTTP address for Git LFS`);
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new LfsError(`${u.protocol} is not HTTP`);
    const problem = await this.opts.hostProblem(u.hostname.replace(/^\[|\]$/g, ''));
    if (problem) throw new LfsError(problem);
    const res = await fetch(url, { ...init, redirect: 'manual' }).catch((e: unknown) => {
      // The message of fetch is only "fetch failed". The reason is in its cause.
      const cause = e instanceof Error && e.cause instanceof Error ? e.cause : e;
      throw new LfsError(`the request to ${u.host} was not successful: ${errorText(cause)}`);
    });
    if (res.status >= 300 && res.status < 400) throw new LfsError(`the LFS server sent a redirect for ${u.host}`);
    return res;
  }
}

/**
 * Gitea and Forgejo ask for `Transfer-Encoding: chunked`. This header is for one
 * connection, and fetch rejects it. The body has a known length.
 */
function uploadHeaders(given: Record<string, string>, size: number): Headers {
  const headers = new Headers({ 'content-type': 'application/octet-stream' });
  for (const [name, value] of Object.entries(given)) headers.set(name, value);
  headers.delete('transfer-encoding');
  headers.set('content-length', String(size));
  return headers;
}

async function text(res: Response): Promise<string> {
  return (await res.text().catch(() => '')).slice(0, 300);
}

/**
 * The view of BareRepo on the LFS files of its repo. With it, trees, diffs and
 * blob reads show the content of a pointer, and commits store the content of an
 * LFS path as an object with its pointer.
 */
export interface LfsView {
  /** The sha and the size of the content of a known pointer blob. */
  contentOf(pointerSha: string): { sha: string; size: number } | null;
  /** The pointer blob of LFS content. */
  pointerOf(contentSha: string): string | null;
  /** The file in the object store that has this content. */
  fileOf(contentSha: string): { path: string; size: number } | null;
  /** The paths that go to LFS by the .gitattributes of the commit. */
  lfsPaths(commit: string | null, paths: readonly string[]): Promise<Set<string>>;
  /** Stores content as an object, and returns the sha of its pointer blob. */
  store(content: Uint8Array | { sha: string; size: number }): Promise<string>;
  /** Uploads the objects of the pointers in the commit. If this is not successful, the push must not occur. */
  beforePush(commit: string): Promise<void>;
  /** Gets the objects of the pointers in the commits. */
  afterFetch(commits: readonly (string | null)[]): Promise<void>;
  /** The same, only for some paths of an old commit. */
  fetchOld(commit: string, gitPaths: readonly string[]): Promise<void>;
}
