import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isValidRelPath, ZERO_SHA } from '@vault-colab/shared';
import { type RepoAuth, withAuth } from './auth.ts';
import { GitError, git } from './exec.ts';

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

/** A change to the index, in repo paths. */
export type IndexChange =
  | { op: 'upsert'; path: string; content: Uint8Array }
  | { op: 'delete'; path: string }
  | { op: 'rename'; fromPath: string; path: string; content?: Uint8Array };

export interface BuildCommitOptions {
  parent: string | null;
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

  /** Fetch every branch from origin; returns the head of our branch, or null if it has none yet. */
  async fetch(): Promise<string | null> {
    await withAuth(this.auth, (env) =>
      git(['fetch', '--quiet', '--prune', 'origin', '+refs/heads/*:refs/remotes/origin/*'], { cwd: this.dir, env }),
    );
    return this.head();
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

  async writeBlob(content: Uint8Array): Promise<string> {
    const { stdout } = await git(['hash-object', '-w', '--stdin'], { cwd: this.dir, input: content });
    return stdout.toString('utf8').trim();
  }

  /**
   * Build a commit on top of `parent` without a working tree: a temporary index
   * read from the parent, changed with update-index, then write-tree and
   * commit-tree (design doc: How the service commits, step 3).
   */
  async buildCommit(opts: BuildCommitOptions): Promise<string> {
    const indexFile = join(this.dir, `vault-colab-index-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: indexFile };
    try {
      await git(opts.parent ? ['read-tree', opts.parent] : ['read-tree', '--empty'], { cwd: this.dir, env });

      const touched = opts.changes.flatMap((c) => (c.op === 'rename' ? [c.fromPath, c.path] : [c.path]));
      const existing = opts.parent ? await this.entriesAt(opts.parent, touched) : new Map<string, TreeEntry>();

      let info = '';
      for (const change of opts.changes) {
        if (change.op === 'upsert') {
          const sha = await this.writeBlob(change.content);
          const mode = existing.get(change.path)?.mode ?? '100644';
          info += `${mode} ${sha}\t${change.path}\0`;
        } else if (change.op === 'delete') {
          info += `0 ${ZERO_SHA}\t${change.path}\0`;
        } else {
          const from = existing.get(change.fromPath);
          if (!from) throw new Error(`rename source missing: ${change.fromPath}`);
          const sha = change.content ? await this.writeBlob(change.content) : from.sha;
          info += `0 ${ZERO_SHA}\t${change.fromPath}\0`;
          info += `${from.mode} ${sha}\t${change.path}\0`;
        }
      }
      await git(['update-index', '-z', '--index-info'], { cwd: this.dir, env, input: info });

      const tree = (await git(['write-tree'], { cwd: this.dir, env })).stdout.toString('utf8').trim();
      const args = ['commit-tree', tree];
      if (opts.parent) args.push('-p', opts.parent);
      args.push('-F', '-');
      const { stdout } = await git(args, {
        cwd: this.dir,
        input: opts.message,
        env: {
          GIT_AUTHOR_NAME: opts.author.name,
          GIT_AUTHOR_EMAIL: opts.author.email,
          GIT_COMMITTER_NAME: opts.committer.name,
          GIT_COMMITTER_EMAIL: opts.committer.email,
        },
      });
      return stdout.toString('utf8').trim();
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
