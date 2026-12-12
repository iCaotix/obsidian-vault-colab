import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { isValidRelPath, ZERO_SHA } from '@vault-colab/shared';
import { type RepoAuth, withAuth } from './auth.ts';
import { GitError, git, gitStream } from './exec.ts';

export interface TreeEntry {
  /** Full path in the repo. */
  path: string;
  mode: string;
  sha: string;
  size: number;
}

export interface Identity {
  name: string;
  email: string;
}

/** A blob already in the clone, such as a file a device uploaded: its sha and size. */
export interface StoredBlob {
  sha: string;
  size: number;
}

/** A file's new content: bytes to write as a blob, or a blob the clone already has. */
export type Content = Uint8Array | StoredBlob;

export const contentSize = (c: Content): number => (c instanceof Uint8Array ? c.byteLength : c.size);

/** A change to the index, in repo paths. `set` takes a blob the clone already has. */
export type IndexChange =
  | { op: 'upsert'; path: string; content: Content }
  | { op: 'set'; path: string; mode: string; sha: string }
  | { op: 'delete'; path: string }
  | { op: 'rename'; fromPath: string; path: string; content?: Content };

/** One path that differs between two commits; a null sha is a missing file. */
export interface TreeChange {
  path: string;
  oldSha: string | null;
  newSha: string | null;
  newMode: string | null;
}

export interface BuildCommitOptions {
  parent: string | null;
  /** The commit whose tree the changes apply to; the parent when left out. */
  from?: string | null;
  changes: readonly IndexChange[];
  author: Identity;
  committer: Identity;
  message: string;
}

export class PushRejectedError extends Error {
  readonly detail: string;

  constructor(detail: string) {
    super(`push rejected: ${detail}`);
    this.name = 'PushRejectedError';
    this.detail = detail;
  }
}

/** Regular files only. Symlinks (120000) and submodules (160000) are not synced. */
const FILE_MODES = new Set(['100644', '100755']);

/** Git's empty tree, which every repo knows without storing it. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * The working copy (design doc: Working copy and Save): one commit whose
 * parent is the branch head it is based on and whose tree holds every synced
 * change not saved yet.
 */
export const WORK_REF = 'refs/vault-colab/work';
/** The working copy as the host holds it, from the last fetch: its backup. */
export const HOST_WORK_REF = 'refs/vault-colab-host/work';

/**
 * The service's bare clone of one connected repo (design doc: Data model, Clones).
 *
 * The branch's last fetched or pushed state lives in refs/remotes/origin/<branch>.
 * Nothing here takes a lock; callers serialise writes per repo.
 */
export class BareRepo {
  readonly dir: string;
  readonly branch: string;
  private auth: RepoAuth;

  constructor(dir: string, branch: string, auth: RepoAuth) {
    this.dir = dir;
    this.branch = branch;
    this.auth = auth;
  }

  get trackingRef(): string {
    return `refs/remotes/origin/${this.branch}`;
  }

  setAuth(auth: RepoAuth): void {
    this.auth = auth;
  }

  static async clone(url: string, dir: string, branch: string, auth: RepoAuth): Promise<BareRepo> {
    await withAuth(auth, (env) => git(['clone', '--bare', '--quiet', '--', url, dir], { env }));
    const repo = new BareRepo(dir, branch, auth);
    await repo.fetch();
    return repo;
  }

  /**
   * Fetch every branch from origin, and the backup of the working copy;
   * returns the head of our branch, or null if it has none yet.
   */
  async fetch(): Promise<string | null> {
    await withAuth(this.auth, (env) =>
      git(
        [
          'fetch',
          '--quiet',
          '--prune',
          'origin',
          '+refs/heads/*:refs/remotes/origin/*',
          '+refs/vault-colab/*:refs/vault-colab-host/*',
        ],
        { cwd: this.dir, env },
      ),
    );
    return this.head();
  }

  /** The commit a ref points at, or null when it does not exist. */
  async resolve(ref: string): Promise<string | null> {
    try {
      const { stdout } = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: this.dir });
      return stdout.toString('utf8').trim();
    } catch (e) {
      if (e instanceof GitError && e.code === 1) return null;
      throw e;
    }
  }

  async setRef(ref: string, commit: string | null): Promise<void> {
    await git(commit ? ['update-ref', ref, commit] : ['update-ref', '-d', ref], { cwd: this.dir });
  }

  /** The first parent of a commit, or null for a root commit. */
  async parentOf(commit: string): Promise<string | null> {
    const { stdout } = await git(['rev-list', '--parents', '-n', '1', commit], { cwd: this.dir });
    return stdout.toString('utf8').trim().split(' ')[1] ?? null;
  }

  async treeOf(commit: string): Promise<string> {
    return (await git(['rev-parse', `${commit}^{tree}`], { cwd: this.dir })).stdout.toString('utf8').trim();
  }

  /**
   * The paths that differ between two commits, regular files only; `from`
   * null compares with an empty tree. Renames are a delete and a create.
   */
  async diff(from: string | null, to: string): Promise<TreeChange[]> {
    const { stdout } = await git(['diff-tree', '-r', '-z', '--no-renames', '--raw', from ?? EMPTY_TREE, to], {
      cwd: this.dir,
    });
    const parts = stdout.toString('utf8').split('\0');
    const changes: TreeChange[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [oldMode, newMode, oldSha, newSha] = parts[i]!.slice(1).split(' ');
      const path = parts[i + 1]!;
      const regular = (mode: string | undefined) => mode !== undefined && FILE_MODES.has(mode);
      if (!isValidRelPath(path) || (!regular(oldMode) && !regular(newMode))) continue;
      changes.push({
        path,
        oldSha: regular(oldMode) ? oldSha! : null,
        newSha: regular(newMode) ? newSha! : null,
        newMode: regular(newMode) ? newMode! : null,
      });
    }
    return changes;
  }

  /**
   * The renames between two commits that Git finds by content (50% alike,
   * as for `git log`): new path to old path, regular files only.
   */
  async renames(from: string | null, to: string): Promise<Map<string, string>> {
    const { stdout } = await git(['diff-tree', '-r', '-z', '-M', '--diff-filter=R', '--raw', from ?? EMPTY_TREE, to], {
      cwd: this.dir,
    });
    const parts = stdout.toString('utf8').split('\0');
    const renames = new Map<string, string>();
    // Each rename: ":<modes> <shas> R<score>", the old path, the new path.
    for (let i = 0; i + 2 < parts.length; i += 3) {
      const [oldMode, newMode] = parts[i]!.slice(1).split(' ');
      const [oldPath, newPath] = [parts[i + 1]!, parts[i + 2]!];
      if (!FILE_MODES.has(oldMode ?? '') || !FILE_MODES.has(newMode ?? '')) continue;
      if (isValidRelPath(oldPath) && isValidRelPath(newPath)) renames.set(newPath, oldPath);
    }
    return renames;
  }

  /** A commit of an existing tree; no parent for a root commit. */
  async commitTree(tree: string, parent: string | null, message: string, author: Identity, committer: Identity) {
    const args = ['commit-tree', tree];
    if (parent) args.push('-p', parent);
    args.push('-F', '-');
    const { stdout } = await git(args, {
      cwd: this.dir,
      input: message,
      env: {
        GIT_AUTHOR_NAME: author.name,
        GIT_AUTHOR_EMAIL: author.email,
        GIT_COMMITTER_NAME: committer.name,
        GIT_COMMITTER_EMAIL: committer.email,
      },
    });
    return stdout.toString('utf8').trim();
  }

  /**
   * Push the working copy to the host's WORK_REF, its backup there. Forced,
   * since each working copy replaces the last; a branch is never pushed so.
   */
  async pushWork(commit: string): Promise<void> {
    await withAuth(this.auth, (env) =>
      git(['push', '--porcelain', '--quiet', '--force', 'origin', `${commit}:${WORK_REF}`], { cwd: this.dir, env }),
    );
    await this.setRef(HOST_WORK_REF, commit);
  }

  async head(): Promise<string | null> {
    try {
      const { stdout } = await git(['rev-parse', '--verify', '--quiet', `${this.trackingRef}^{commit}`], {
        cwd: this.dir,
      });
      return stdout.toString('utf8').trim();
    } catch (e) {
      if (e instanceof GitError && e.code === 1) return null;
      throw e;
    }
  }

  /** Every regular file in `commit`, optionally limited to the folder `prefix` ("a/b/"). */
  async listTree(commit: string, prefix = ''): Promise<TreeEntry[]> {
    const args = ['ls-tree', '-r', '-l', '-z', '--full-tree', commit];
    if (prefix !== '') args.push('--', prefix);
    const { stdout } = await git(args, { cwd: this.dir });
    return parseLsTree(stdout).filter((e) => e.path.startsWith(prefix));
  }

  /** The entries at exactly these paths in `commit`; missing paths are absent from the map. */
  async entriesAt(commit: string, paths: readonly string[]): Promise<Map<string, TreeEntry>> {
    const result = new Map<string, TreeEntry>();
    if (paths.length === 0) return result;
    const wanted = new Set(paths);
    const { stdout } = await git(['ls-tree', '-r', '-l', '-z', '--full-tree', commit, '--', ...wanted], {
      cwd: this.dir,
    });
    for (const entry of parseLsTree(stdout)) {
      if (wanted.has(entry.path)) result.set(entry.path, entry);
    }
    return result;
  }

  async readBlob(sha: string): Promise<Buffer> {
    const { stdout } = await git(['cat-file', 'blob', sha], { cwd: this.dir });
    return stdout;
  }

  /** The sizes of blobs, by sha; one git for all of them. */
  async blobSizes(shas: readonly string[]): Promise<Map<string, number>> {
    if (shas.length === 0) return new Map();
    const input = `${[...new Set(shas)].join('\n')}\n`;
    const { stdout } = await git(['cat-file', '--batch-check=%(objectname) %(objectsize)'], { cwd: this.dir, input });
    const lines = stdout.toString('utf8').trim().split('\n');
    return new Map(lines.map((l) => l.split(' ')).map(([sha, size]) => [sha!, Number(size)]));
  }

  /**
   * A blob's content as a stream, never whole in memory, with its size: for a
   * device's download. With `part`, only that much of it, cut at its end.
   */
  async streamBlob(
    sha: string,
    part?: { offset: number; length: number },
  ): Promise<{ size: number; stream: Readable }> {
    const { stdout } = await git(['cat-file', '-s', sha], { cwd: this.dir });
    const size = Number(stdout.toString('utf8').trim());
    const open = () => gitStream(['cat-file', 'blob', sha], { cwd: this.dir });
    return { size, stream: part ? partOf(open, part.offset, part.length) : open() };
  }

  async writeBlob(content: Uint8Array): Promise<string> {
    const { stdout } = await git(['hash-object', '-w', '--stdin'], { cwd: this.dir, input: content });
    return stdout.toString('utf8').trim();
  }

  /**
   * Store a file on disk as a blob: its sha. Git streams it from the file
   * into a pack (above core.bigFileThreshold, exec.ts), so the file's size
   * never has to fit in memory, as it would through stdin.
   */
  async writeBlobFrom(file: string): Promise<string> {
    const { stdout } = await git(['hash-object', '-w', '--no-filters', '--', file], { cwd: this.dir });
    return stdout.toString('utf8').trim();
  }

  private blobOf(content: Content): Promise<string> {
    return content instanceof Uint8Array ? this.writeBlob(content) : Promise.resolve(content.sha);
  }

  /**
   * Build a commit on top of `parent` without a working tree: a temporary index
   * read from the parent, changed with update-index, then write-tree and
   * commit-tree (design doc: How the service commits, step 3).
   */
  async buildCommit(opts: BuildCommitOptions): Promise<string> {
    const indexFile = join(this.dir, `vault-colab-index-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: indexFile };
    const from = opts.from === undefined ? opts.parent : opts.from;
    try {
      await git(from ? ['read-tree', from] : ['read-tree', '--empty'], { cwd: this.dir, env });

      const touched = opts.changes.flatMap((c) => (c.op === 'rename' ? [c.fromPath, c.path] : [c.path]));
      const existing = from ? await this.entriesAt(from, touched) : new Map<string, TreeEntry>();

      let info = '';
      for (const change of opts.changes) {
        if (change.op === 'upsert') {
          const sha = await this.blobOf(change.content);
          const mode = existing.get(change.path)?.mode ?? '100644';
          info += `${mode} ${sha}\t${change.path}\0`;
        } else if (change.op === 'set') {
          info += `${change.mode} ${change.sha}\t${change.path}\0`;
        } else if (change.op === 'delete') {
          info += `0 ${ZERO_SHA}\t${change.path}\0`;
        } else {
          const from = existing.get(change.fromPath);
          if (!from) throw new Error(`rename source missing: ${change.fromPath}`);
          const sha = change.content ? await this.blobOf(change.content) : from.sha;
          info += `0 ${ZERO_SHA}\t${change.fromPath}\0`;
          info += `${from.mode} ${sha}\t${change.path}\0`;
        }
      }
      await git(['update-index', '-z', '--index-info'], { cwd: this.dir, env, input: info });

      const tree = (await git(['write-tree'], { cwd: this.dir, env })).stdout.toString('utf8').trim();
      return await this.commitTree(tree, opts.parent, opts.message, opts.author, opts.committer);
    } finally {
      await rm(indexFile, { force: true });
    }
  }

  /**
   * Push `commit` to the branch. Never forced: the host accepts it only as a
   * fast-forward, which is the compare-and-swap the commit flow relies on.
   */
  async push(commit: string): Promise<void> {
    try {
      await withAuth(this.auth, (env) =>
        git(['push', '--porcelain', '--quiet', 'origin', `${commit}:refs/heads/${this.branch}`], {
          cwd: this.dir,
          env,
        }),
      );
    } catch (e) {
      if (e instanceof GitError && isRejection(e)) throw new PushRejectedError(e.stderr.trim() || e.stdout.trim());
      throw e;
    }
    await git(['update-ref', this.trackingRef, commit], { cwd: this.dir });
  }

  /** Push a ref and delete it again, to prove write access (design doc: Connecting a repo, step 4). */
  async probePush(ref: string): Promise<void> {
    await withAuth(this.auth, async (env) => {
      const head = await this.head();
      const source = head ?? (await this.emptyCommit());
      await git(['push', '--quiet', 'origin', `${source}:${ref}`], { cwd: this.dir, env });
      await git(['push', '--quiet', 'origin', `:${ref}`], { cwd: this.dir, env });
    });
  }

  private async emptyCommit(): Promise<string> {
    const tree = (await git(['mktree'], { cwd: this.dir, input: '' })).stdout.toString('utf8').trim();
    const probe = { name: 'Vault Colab', email: 'probe@vault-colab.invalid' };
    const { stdout } = await git(['commit-tree', tree, '-m', 'Vault Colab write probe'], {
      cwd: this.dir,
      env: {
        GIT_AUTHOR_NAME: probe.name,
        GIT_AUTHOR_EMAIL: probe.email,
        GIT_COMMITTER_NAME: probe.name,
        GIT_COMMITTER_EMAIL: probe.email,
      },
    });
    return stdout.toString('utf8').trim();
  }

  /** True when the clone has this commit. */
  async hasCommit(sha: string): Promise<boolean> {
    try {
      await git(['cat-file', '-e', `${sha}^{commit}`], { cwd: this.dir });
      return true;
    } catch (e) {
      if (e instanceof GitError) return false;
      throw e;
    }
  }

  /** True when `ancestor` is reachable from `commit`; false when the clone does not have `ancestor` at all. */
  async isAncestor(ancestor: string, commit: string): Promise<boolean> {
    if (!(await this.hasCommit(ancestor))) return false;
    try {
      await git(['merge-base', '--is-ancestor', ancestor, commit], { cwd: this.dir });
      return true;
    } catch (e) {
      if (e instanceof GitError && e.code === 1) return false;
      throw e;
    }
  }

  /** Packed plus loose object size in bytes, from `git count-objects -v`. */
  async packedSize(): Promise<number> {
    const { stdout } = await git(['count-objects', '-v'], { cwd: this.dir });
    let kib = 0;
    for (const line of stdout.toString('utf8').split('\n')) {
      const [key, value] = line.split(': ');
      if (key === 'size' || key === 'size-pack') kib += Number(value);
    }
    return kib * 1024;
  }
}

function isRejection(e: GitError): boolean {
  const text = `${e.stdout}\n${e.stderr}`;
  return /^!/m.test(e.stdout) || /\[rejected\]|fetch first|non-fast-forward/.test(text);
}

/**
 * Parse `git ls-tree -r -l -z` output: "<mode> <type> <sha> <size>\t<path>\0".
 *
 * Entries whose path fails the path check that every client path passes
 * (design doc: Access rules) are left out, so no tree, blob read or share
 * reaches them. Git stores what it is given: anyone with push access can write
 * tree entries named `..`, `.git` or with a backslash, and a host that does not
 * fsck accepts them. Such an entry would reach a recipient as `../file`,
 * outside the shared folder.
 */
function parseLsTree(out: Buffer): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const record of out.toString('utf8').split('\0')) {
    if (record === '') continue;
    const tab = record.indexOf('\t');
    const [mode, type, sha, size] = record.slice(0, tab).split(/ +/);
    const path = record.slice(tab + 1);
    if (type !== 'blob' || !mode || !sha || !FILE_MODES.has(mode)) continue;
    if (!isValidRelPath(path)) continue;
    entries.push({ path, mode, sha, size: Number(size) });
  }
  return entries;
}

/**
 * Bytes `offset` to `offset + length` of a stream. Git cannot seek in a blob,
 * so what comes before is read and dropped, and what comes after never read:
 * leaving the loop ends git. Git starts with the first read, so a stream that
 * nobody reads leaves no process behind.
 */
function partOf(open: () => Readable, offset: number, length: number): Readable {
  async function* bytes() {
    let at = 0;
    for await (const chunk of open() as AsyncIterable<Buffer>) {
      const part = chunk.subarray(Math.max(0, offset - at), Math.max(0, offset + length - at));
      if (part.length > 0) yield part;
      at += chunk.length;
      if (at >= offset + length) return;
    }
  }
  return Readable.from(bytes(), { objectMode: false });
}
