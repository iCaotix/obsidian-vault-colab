import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import type { RepoLfsInfo } from '@vault-collab/shared';
import type { Db } from './db.ts';
import { GitError, git, gitStream } from './git/exec.ts';
import {
  formatPointer,
  hasObject,
  type LfsClient,
  type LfsObject,
  type LfsView,
  objectPath,
  POINTER_MAX_BYTES,
  parsePointer,
  storeObject,
} from './git/lfs.ts';
import type { BareRepo } from './git/repo.ts';
import { addLfsBlob, type LfsBlobRow, lfsBlobs, markLfsUploaded } from './store/lfs.ts';

// Git LFS for one repo (docs/design/git-lfs.md). BareRepo uses it through
// LfsView. The pointers stay on the service: the devices see the content, with
// the sha that this content has as a usual blob.

export interface RepoLfsParts {
  client(operation: 'download' | 'upload'): Promise<LfsClient>;
  /** A pointer whose object the LFS server does not give. Devices get the pointer file. */
  missing(paths: readonly string[], detail: string): void;
}

/** "<mode> <type> <sha> <size>\t<path>\0" for each blob. */
function rawTree(out: Buffer): { path: string; sha: string; size: number }[] {
  const entries: { path: string; sha: string; size: number }[] = [];
  for (const record of out.toString('utf8').split('\0')) {
    if (record === '') continue;
    const tab = record.indexOf('\t');
    const [, type, sha, size] = record.slice(0, tab).split(/ +/);
    if (type === 'blob' && sha) entries.push({ path: record.slice(tab + 1), sha, size: Number(size) });
  }
  return entries;
}

/** The sha of the content as a usual Git blob. */
async function blobShaOf(data: Readable, size: number): Promise<string> {
  const hash = createHash('sha1').update(`blob ${size}\0`);
  for await (const chunk of data) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export class RepoLfs implements LfsView {
  private readonly db: Db;
  private readonly repoId: number;
  private readonly dir: string;
  private readonly parts: RepoLfsParts;
  private rows: Map<string, LfsBlobRow> | null = null;
  private byContent = new Map<string, LfsBlobRow>();
  /** For each commit: if its root .gitattributes has an LFS line. Commits never change. */
  private readonly lfsOn = new Map<string, boolean>();
  private summaryAt: { commit: string; info: RepoLfsInfo | null } | null = null;

  constructor(db: Db, repoId: number, gitDir: string, parts: RepoLfsParts) {
    this.db = db;
    this.repoId = repoId;
    this.dir = gitDir;
    this.parts = parts;
  }

  client(operation: 'download' | 'upload'): Promise<LfsClient> {
    return this.parts.client(operation);
  }

  /** For RepoInfo. Null when the commit has no LFS lines and no pointers. */
  async summary(repo: BareRepo, commit: string): Promise<RepoLfsInfo | null> {
    if (this.summaryAt?.commit === commit) return this.summaryAt.info;
    let text = '';
    try {
      text = (await git(['cat-file', 'blob', `${commit}:.gitattributes`], { cwd: this.dir })).stdout.toString('utf8');
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
    }
    const { types, other } = lfsAttributes(text);
    const inLfs = (await repo.lfsFiles(commit)).filter((f) => f.pointer);
    const info =
      types.length === 0 && other.length === 0 && inLfs.length === 0
        ? null
        : { types, other, files: inLfs.length, bytes: inLfs.reduce((n, f) => n + f.size, 0) };
    this.summaryAt = { commit, info };
    return info;
  }

  private known(): Map<string, LfsBlobRow> {
    if (!this.rows) {
      this.rows = new Map(lfsBlobs(this.db, this.repoId).map((r) => [r.pointer_sha, r]));
      this.byContent = new Map([...this.rows.values()].map((r) => [r.content_sha, r]));
    }
    return this.rows;
  }

  private add(row: LfsBlobRow): void {
    addLfsBlob(this.db, this.repoId, row, row.uploaded === 1);
    const before = this.known().get(row.pointer_sha);
    const next = { ...row, uploaded: Math.max(row.uploaded, before?.uploaded ?? 0) };
    this.known().set(row.pointer_sha, next);
    this.byContent.set(row.content_sha, next);
  }

  contentOf(pointerSha: string): { sha: string; size: number } | null {
    const r = this.known().get(pointerSha);
    return r ? { sha: r.content_sha, size: r.size } : null;
  }

  pointerOf(contentSha: string): string | null {
    this.known();
    return this.byContent.get(contentSha)?.pointer_sha ?? null;
  }

  fileOf(contentSha: string): { path: string; size: number } | null {
    this.known();
    const r = this.byContent.get(contentSha);
    return r ? { path: objectPath(this.dir, r.oid), size: r.size } : null;
  }

  async lfsPaths(commit: string | null, paths: readonly string[]): Promise<Set<string>> {
    if (!commit || paths.length === 0 || !(await this.isOn(commit))) return new Set();
    const { stdout } = await git(['check-attr', `--source=${commit}`, '-z', '--stdin', 'filter'], {
      cwd: this.dir,
      input: `${paths.join('\0')}\0`,
    });
    const parts = stdout.toString('utf8').split('\0');
    const lfs = new Set<string>();
    for (let i = 0; i + 2 < parts.length; i += 3) if (parts[i + 2] === 'lfs') lfs.add(parts[i]!);
    return lfs;
  }

  /** The root .gitattributes of the commit has a line with filter=lfs. */
  private async isOn(commit: string): Promise<boolean> {
    let on = this.lfsOn.get(commit);
    if (on === undefined) {
      try {
        const { stdout } = await git(['cat-file', 'blob', `${commit}:.gitattributes`], { cwd: this.dir });
        on = /\bfilter=lfs\b/.test(stdout.toString('utf8'));
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        on = false;
      }
      this.lfsOn.set(commit, on);
    }
    return on;
  }

  async store(content: Uint8Array | { sha: string; size: number }): Promise<string> {
    const bytes = content instanceof Uint8Array;
    const stream = bytes
      ? Readable.from([Buffer.from(content)])
      : gitStream(['cat-file', 'blob', content.sha], { cwd: this.dir });
    const object = await storeObject(this.dir, stream);
    const contentSha = bytes
      ? await blobShaOf(Readable.from([Buffer.from(content)]), object.size)
      : (content as { sha: string }).sha;
    const pointer = (
      await git(['hash-object', '-w', '--stdin'], { cwd: this.dir, input: formatPointer(object) })
    ).stdout
      .toString('utf8')
      .trim();
    if (!this.known().has(pointer)) {
      this.add({ pointer_sha: pointer, content_sha: contentSha, oid: object.oid, size: object.size, uploaded: 0 });
    }
    return pointer;
  }

  async beforePush(commit: string): Promise<void> {
    const pending = [...this.known().values()].filter((r) => r.uploaded === 0);
    if (pending.length === 0) return;
    const { stdout } = await git(['ls-tree', '-r', '-l', '-z', '--full-tree', commit], { cwd: this.dir });
    const inTree = new Set(rawTree(stdout).map((e) => e.sha));
    const wanted = pending.filter((r) => inTree.has(r.pointer_sha));
    if (wanted.length === 0) return;
    try {
      const client = await this.parts.client('upload');
      await client.upload(
        this.dir,
        wanted.map((r) => ({ oid: r.oid, size: r.size })),
      );
    } catch (e) {
      // The same handling as a push that is not successful: the state no_push and the message of the host.
      const message = `the upload to Git LFS was not successful: ${e instanceof Error ? e.message : String(e)}`;
      throw new GitError(message, null, '', message, ['lfs', 'upload']);
    }
    for (const r of wanted) {
      markLfsUploaded(this.db, this.repoId, r.pointer_sha);
      this.add({ ...r, uploaded: 1 });
    }
  }

  async afterFetch(commits: readonly (string | null)[]): Promise<void> {
    const found = new Map<string, { path: string; sha: string }>();
    for (const commit of new Set(commits)) {
      if (!commit || !(await this.isOn(commit))) continue;
      const { stdout } = await git(['ls-tree', '-r', '-l', '-z', '--full-tree', commit], { cwd: this.dir });
      const small = rawTree(stdout).filter((e) => e.size < POINTER_MAX_BYTES && !this.known().has(e.sha));
      const lfs = await this.lfsPaths(
        commit,
        small.map((e) => e.path),
      );
      for (const e of small) if (lfs.has(e.path)) found.set(e.sha, e);
    }
    await this.fetchObjects(found);
  }

  async fetchOld(commit: string, gitPaths: readonly string[]): Promise<void> {
    const lfs = await this.lfsPaths(commit, gitPaths);
    if (lfs.size === 0) return;
    const { stdout } = await git(['ls-tree', '-r', '-l', '-z', '--full-tree', commit], { cwd: this.dir });
    const wanted = rawTree(stdout).filter(
      (e) => lfs.has(e.path) && e.size < POINTER_MAX_BYTES && !this.known().has(e.sha),
    );
    await this.fetchObjects(new Map(wanted.map((e) => [e.sha, e])));
  }

  /** `found` contains the possible pointers, by their sha. */
  private async fetchObjects(found: ReadonlyMap<string, { path: string; sha: string }>): Promise<void> {
    if (found.size === 0) return;
    const pointers = new Map<string, LfsObject>();
    for (const sha of found.keys()) {
      const p = parsePointer((await git(['cat-file', 'blob', sha], { cwd: this.dir })).stdout);
      if (p) pointers.set(sha, p);
    }
    const wanted: LfsObject[] = [];
    for (const p of pointers.values()) if (!(await hasObject(this.dir, p))) wanted.push(p);
    if (wanted.length > 0) {
      try {
        await (await this.parts.client('download')).download(this.dir, wanted);
      } catch (e) {
        const paths = [...pointers.keys()].map((sha) => found.get(sha)!.path);
        this.parts.missing(paths, e instanceof Error ? e.message : String(e));
      }
    }
    for (const [sha, p] of pointers) {
      if (!(await hasObject(this.dir, p))) continue;
      const contentSha = await blobShaOf(createReadStream(objectPath(this.dir, p.oid)), p.size);
      this.add({ pointer_sha: sha, content_sha: contentSha, oid: p.oid, size: p.size, uploaded: 1 });
    }
  }
}

/** The line that the service writes for a file type. Other LFS lines stay as they are. */
const typeLine = (ext: string) => `*.${ext} filter=lfs diff=lfs merge=lfs -text`;
const TYPE_LINE = /^\*\.([A-Za-z0-9]+) filter=lfs diff=lfs merge=lfs -text$/;

/** The types in the lines of the service, and the other LFS lines. */
export function lfsAttributes(text: string): { types: string[]; other: string[] } {
  const types: string[] = [];
  const other: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const type = TYPE_LINE.exec(line)?.[1];
    if (type) types.push(type.toLowerCase());
    else if (!line.startsWith('#') && /\bfilter=lfs\b/.test(line)) other.push(line);
  }
  return { types: [...new Set(types)].sort(), other };
}

/** Replaces the lines of the service with lines for `types`. Returns the new text. */
export function withLfsTypes(text: string, types: readonly string[]): string {
  const kept = text
    .split(/\r?\n/)
    .filter((line) => !TYPE_LINE.test(line.trim()))
    .join('\n')
    .replace(/\n+$/, '');
  const lines = [...new Set(types)].sort().map(typeLine);
  return [kept, ...lines].filter((part) => part !== '').join('\n') + (kept || lines.length ? '\n' : '');
}
