import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { isValidRelPath, ZERO_SHA } from '@vault-collab/shared';
import { type RepoAuth, withAuth } from './auth.ts';
import { BIG_FILE_BYTES, GitError, git, gitStream } from './exec.ts';
import type { LfsView } from './lfs.ts';

export interface TreeEntry {
  /** In NFC, as all the paths outside this folder. */
  path: string;
  /** The path as Git has it, for example in NFD from an old Mac. */
  gitPath: string;
  mode: string;
  sha: string;
  size: number;
}

export interface Identity {
  name: string;
  email: string;
}

/** A blob that is already in the clone, for example a file that a device uploaded. */
export interface StoredBlob {
  sha: string;
  size: number;
}

/** Bytes to write as a blob, or a blob that is already in the clone. */
export type Content = Uint8Array | StoredBlob;

export const contentSize = (c: Content): number => (c instanceof Uint8Array ? c.byteLength : c.size);

/** In paths as Git has them (`gitPath`). `set` uses a blob that is already in the clone. */
export type IndexChange =
  | { op: 'upsert'; path: string; content: Content }
  | { op: 'set'; path: string; mode: string; sha: string }
  | { op: 'delete'; path: string }
  | { op: 'rename'; fromPath: string; path: string; content?: Content };

/** A path that is different between two commits. A null sha is a missing file. */
export interface TreeChange {
  /** In NFC. */
  path: string;
  gitPath: string;
  oldSha: string | null;
  newSha: string | null;
  newMode: string | null;
}

export interface BuildCommitOptions {
  parent: string | null;
  /** The commit with the tree to which the changes apply. The default is the parent. */
  from?: string | null;
  changes: readonly IndexChange[];
  author: Identity;
  committer: Identity;
  message: string;
}

export class PushRejectedError extends Error {
  readonly detail: string;

  constructor(detail: string) {
    super(`the host rejected the push: ${detail}`);
    this.name = 'PushRejectedError';
    this.detail = detail;
  }
}

/** The file that tells which paths go to Git LFS. */
const ATTRIBUTES = '.gitattributes';

/**
 * The limit of Linux for all the arguments of a process is 2 MiB, together with
 * its environment, and that of macOS is 1 MiB.
 */
const MAX_ARGUMENTS_BYTES = 512 * 1024;
/** The end of an argument, and its pointer. */
const ARGUMENT_BYTES = 9;

/** True if the name can have more than one form in Unicode. */
const hasForms = (path: string) => /\P{ASCII}/u.test(path);

/** The service does not sync symlinks (120000) and submodules (160000). */
const FILE_MODES = new Set(['100644', '100755']);

/** The empty tree of Git. All repos know it, also when they do not store it. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** The working copy (docs/design/working-copy.md). Its parent is the branch head on which it is based. */
export const WORK_REF = 'refs/vault-collab/work';
/** The working copy on the host at the last fetch: its backup. */
export const HOST_WORK_REF = 'refs/vault-collab-host/work';
/** The same two refs from a service with the name "Vault Colab". */
const OLD_WORK_REF = 'refs/vault-colab/work';
const OLD_HOST_WORK_REF = 'refs/vault-colab-host/work';

/**
 * The service's bare clone of one repo. refs/remotes/origin/<branch> contains
 * the state of the branch at the last fetch or push. This class has no lock. The
 * callers do the writes for each repo in sequence.
 */
export class BareRepo {
  readonly dir: string;
  readonly branch: string;
  private auth: RepoAuth;
  /**
   * Git LFS (docs/design/git-lfs.md). With it, all the tree, diff and blob
   * results show the content of a pointer, and not the pointer.
   */
  lfs: LfsView | null = null;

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

  /** Also fetches the backup of the working copy. Returns the head of the branch, or null if it has none. */
  async fetch(): Promise<string | null> {
    await withAuth(this.auth, (env) =>
      git(
        [
          'fetch',
          '--quiet',
          '--prune',
          'origin',
          '+refs/heads/*:refs/remotes/origin/*',
          '+refs/vault-collab/*:refs/vault-collab-host/*',
          '+refs/vault-colab/*:refs/vault-colab-host/*',
        ],
        { cwd: this.dir, env },
      ),
    );
    const head = await this.head();
    await this.lfs?.afterFetch([head, await this.backup()]);
    return head;
  }

  async resolve(ref: string): Promise<string | null> {
    try {
      const { stdout } = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: this.dir });
      return stdout.toString('utf8').trim();
    } catch (e) {
      if (e instanceof GitError && e.code === 1) return null;
      throw e;
    }
  }

  /** The backup of the working copy on the host, at the last fetch. */
  async backup(): Promise<string | null> {
    return (await this.resolve(HOST_WORK_REF)) ?? (await this.resolve(OLD_HOST_WORK_REF));
  }

  /** Gives the working copy its new name. The next backup does the same on the host. */
  async adoptOldWork(): Promise<void> {
    const old = await this.resolve(OLD_WORK_REF);
    if (!old) return;
    if (!(await this.resolve(WORK_REF))) await this.setRef(WORK_REF, old);
    await this.setRef(OLD_WORK_REF, null);
  }

  async setRef(ref: string, commit: string | null): Promise<void> {
    await git(commit ? ['update-ref', ref, commit] : ['update-ref', '-d', ref], { cwd: this.dir });
  }

  /** Null for a root commit. */
  async parentOf(commit: string): Promise<string | null> {
    const { stdout } = await git(['rev-list', '--parents', '-n', '1', commit], { cwd: this.dir });
    return stdout.toString('utf8').trim().split(' ')[1] ?? null;
  }

  async treeOf(commit: string): Promise<string> {
    return (await git(['rev-parse', `${commit}^{tree}`], { cwd: this.dir })).stdout.toString('utf8').trim();
  }

  /**
   * Only for regular files. If `from` is null, the comparison is with an empty
   * tree. A rename is a deletion and a new file.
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
        path: path.normalize('NFC'),
        gitPath: path,
        oldSha: regular(oldMode) ? this.shown(oldSha!) : null,
        newSha: regular(newMode) ? this.shown(newSha!) : null,
        newMode: regular(newMode) ? newMode! : null,
      });
    }
    return changes;
  }

  /**
   * The renames that Git finds by content, from the new path to the old path, in NFC, only for regular files.
   *
   * To compare a deleted file with an added file, git loads the two blobs into
   * memory, also above core.bigFileThreshold. Two large files of a similar size
   * can use more memory than the container has. Thus, if an added or a deleted
   * file is large, only files with the same content are renames.
   */
  async renames(from: string | null, to: string): Promise<Map<string, string>> {
    const changes = await this.diff(from, to);
    const added = changes.filter((c) => c.oldSha === null).map((c) => c.newSha!);
    const deleted = changes.filter((c) => c.newSha === null).map((c) => c.oldSha!);
    if (added.length === 0 || deleted.length === 0) return new Map();
    const sizes = await this.blobSizes([...added, ...deleted]);
    const large = [...sizes.values()].some((size) => size > BIG_FILE_BYTES);
    const args = ['diff-tree', '-r', '-z', large ? '-M100%' : '-M', '--diff-filter=R', '--raw', from ?? EMPTY_TREE, to];
    const { stdout } = await git(args, { cwd: this.dir });
    const parts = stdout.toString('utf8').split('\0');
    const renames = new Map<string, string>();
    // Each rename: ":<modes> <shas> R<score>", the old path, the new path.
    for (let i = 0; i + 2 < parts.length; i += 3) {
      const [oldMode, newMode] = parts[i]!.slice(1).split(' ');
      const [oldPath, newPath] = [parts[i + 1]!, parts[i + 2]!];
      if (!FILE_MODES.has(oldMode ?? '') || !FILE_MODES.has(newMode ?? '')) continue;
      if (isValidRelPath(oldPath) && isValidRelPath(newPath)) {
        renames.set(newPath.normalize('NFC'), oldPath.normalize('NFC'));
      }
    }
    return renames;
  }

  /**
   * The author date of the newest commit that changed each path, in milliseconds.
   * The paths are in NFC. Git stops when all of them have a date. A path that no
   * commit changed is not in the map.
   */
  async lastChanges(commit: string, paths: Iterable<string>): Promise<Map<string, number>> {
    const dates = new Map<string, number>();
    const open = new Set(paths);
    if (open.size === 0) return dates;
    // A merge gives only the files that are different from all its parents.
    const log = gitStream(['log', '-z', '-c', '--name-only', '--no-renames', '--format=%x02%at', commit], {
      cwd: this.dir,
    });
    let date = 0;
    let rest = '';
    // Each commit: "\x02<seconds>\0", then "\n" and its paths, each with "\0".
    for await (const chunk of log.setEncoding('utf8') as AsyncIterable<string>) {
      const parts = (rest + chunk).split('\0');
      rest = parts.pop()!;
      for (const part of parts) {
        if (part.startsWith('\x02')) {
          date = Number(part.slice(1)) * 1000;
          continue;
        }
        const path = part.replace(/^\n/, '').normalize('NFC');
        if (open.delete(path)) dates.set(path, date);
      }
      if (open.size === 0) break;
    }
    return dates;
  }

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
   * The push uses force, because each working copy replaces the last one. The
   * service never pushes a branch with force.
   */
  async pushWork(commit: string): Promise<void> {
    await this.lfs?.beforePush(commit);
    const old = await this.resolve(OLD_HOST_WORK_REF);
    const refs = [`${commit}:${WORK_REF}`, ...(old ? [`:${OLD_WORK_REF}`] : [])];
    await withAuth(this.auth, (env) =>
      git(['push', '--porcelain', '--quiet', '--force', 'origin', ...refs], { cwd: this.dir, env }),
    );
    await this.setRef(HOST_WORK_REF, commit);
    if (old) await this.setRef(OLD_HOST_WORK_REF, null);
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

  /** Only regular files. `prefix` can limit them to a folder ("a/b/"), in NFC. */
  async listTree(commit: string, prefix = ''): Promise<TreeEntry[]> {
    const args = ['ls-tree', '-r', '-l', '-z', '--full-tree', commit];
    // Git can have the folder in a different form of Unicode, or in two forms.
    if (prefix !== '' && !hasForms(prefix)) args.push('--', prefix);
    const { stdout } = await git(args, { cwd: this.dir });
    return parseLsTree(stdout)
      .filter((e) => e.path.startsWith(prefix))
      .map((e) => this.shownEntry(e));
  }

  /** Each file of the commit with the sha and the size of its content, and if it is an LFS pointer that the service knows. */
  async lfsFiles(commit: string): Promise<(TreeEntry & { pointer: boolean })[]> {
    const { stdout } = await git(['ls-tree', '-r', '-l', '-z', '--full-tree', commit], { cwd: this.dir });
    return parseLsTree(stdout).map((e) => ({ ...this.shownEntry(e), pointer: this.lfs?.contentOf(e.sha) != null }));
  }

  /** The sha of the content of a known LFS pointer, or the sha itself. */
  private shown(sha: string): string {
    return this.lfs?.contentOf(sha)?.sha ?? sha;
  }

  private shownEntry(e: TreeEntry): TreeEntry {
    const content = this.lfs?.contentOf(e.sha);
    return content ? { ...e, sha: content.sha, size: content.size } : e;
  }

  /**
   * By the given paths. Missing paths are not in the map. A path that Git does
   * not have in this form gives the file with the same name in a different form
   * of Unicode. Its `gitPath` is then different from the key.
   */
  async entriesAt(commit: string, paths: readonly string[]): Promise<Map<string, TreeEntry>> {
    const result = new Map<string, TreeEntry>();
    if (paths.length === 0) return result;
    const wanted = new Set(paths);
    const args = ['ls-tree', '-r', '-l', '-z', '--full-tree', commit];
    // With too many arguments, git does not start.
    let length = 0;
    for (const path of wanted) length += Buffer.byteLength(path) + ARGUMENT_BYTES;
    const full = length > MAX_ARGUMENTS_BYTES;
    const found = parseLsTree((await git(full ? args : [...args, '--', ...wanted], { cwd: this.dir })).stdout);
    for (const entry of found) if (wanted.has(entry.gitPath)) result.set(entry.gitPath, this.shownEntry(entry));
    const others = [...wanted].filter((path) => !result.has(path) && hasForms(path));
    if (others.length === 0) return result;
    const byName = new Map<string, TreeEntry>();
    for (const entry of full ? found : parseLsTree((await git(args, { cwd: this.dir })).stdout)) {
      byName.set(entry.path, entry);
    }
    for (const path of others) {
      const entry = byName.get(path.normalize('NFC'));
      if (entry) result.set(path, this.shownEntry(entry));
    }
    return result;
  }

  /**
   * For each path in NFC, the path to use in Git. A file keeps the form of its
   * name. A new file goes into the existing folder, whose name can have a
   * different form.
   */
  async gitPaths(commit: string | null, paths: readonly string[]): Promise<Map<string, string>> {
    const result = new Map(paths.map((path) => [path, path]));
    const wanted = paths.filter(hasForms);
    if (!commit || wanted.length === 0) return result;
    const files = new Map<string, string>();
    const folders = new Map<string, string>();
    /** If Git has the two forms, NFC has priority. */
    const add = (map: Map<string, string>, gitPath: string) => {
      const path = gitPath.normalize('NFC');
      if (path === gitPath || !map.has(path)) map.set(path, gitPath);
    };
    for (const { gitPath } of await this.listTree(commit)) {
      add(files, gitPath);
      for (let i = gitPath.indexOf('/'); i > 0; i = gitPath.indexOf('/', i + 1)) add(folders, gitPath.slice(0, i));
    }
    for (const path of wanted) {
      let gitPath = files.get(path);
      for (let i = path.lastIndexOf('/'); i > 0 && gitPath === undefined; i = path.lastIndexOf('/', i - 1)) {
        const folder = folders.get(path.slice(0, i));
        if (folder !== undefined) gitPath = folder + path.slice(i);
      }
      result.set(path, gitPath ?? path);
    }
    return result;
  }

  async readBlob(sha: string): Promise<Buffer> {
    const file = this.lfs?.fileOf(sha);
    if (file) return readFile(file.path);
    const { stdout } = await git(['cat-file', 'blob', sha], { cwd: this.dir });
    return stdout;
  }

  /** One git process gets all of them. A sha that the repo does not have is not in the result. */
  async readBlobs(shas: readonly string[]): Promise<Map<string, Buffer>> {
    const blobs = new Map<string, Buffer>();
    const inGit: string[] = [];
    for (const sha of new Set(shas)) {
      const file = this.lfs?.fileOf(sha);
      if (file) blobs.set(sha, await readFile(file.path));
      else inGit.push(sha);
    }
    if (inGit.length === 0) return blobs;
    const input = `${inGit.join('\n')}\n`;
    const { stdout } = await git(['cat-file', '--batch'], { cwd: this.dir, input });
    // Each object: "<sha> <type> <size>\n<content>\n", or "<sha> missing\n".
    let at = 0;
    while (at < stdout.length) {
      const end = stdout.indexOf(10, at);
      const [sha, type, size] = stdout.subarray(at, end).toString('utf8').split(' ');
      at = end + 1;
      if (type === 'missing' || size === undefined) continue;
      const n = Number(size);
      if (type === 'blob') blobs.set(sha!, stdout.subarray(at, at + n));
      at += n + 1;
    }
    return blobs;
  }

  /** One git process gets all of them. */
  async blobSizes(shas: readonly string[]): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    const inGit: string[] = [];
    for (const sha of new Set(shas)) {
      const file = this.lfs?.fileOf(sha);
      if (file) sizes.set(sha, file.size);
      else inGit.push(sha);
    }
    if (inGit.length === 0) return sizes;
    const input = `${inGit.join('\n')}\n`;
    const { stdout } = await git(['cat-file', '--batch-check=%(objectname) %(objectsize)'], { cwd: this.dir, input });
    for (const line of stdout.toString('utf8').trim().split('\n')) {
      const [sha, size] = line.split(' ');
      if (sha && size !== 'missing') sizes.set(sha, Number(size));
    }
    return sizes;
  }

  /** With `part`, the stream contains only that part, or less at the end of the blob. */
  async streamBlob(
    sha: string,
    part = { offset: 0, length: Number.POSITIVE_INFINITY },
  ): Promise<{ size: number; stream: Readable }> {
    const file = this.lfs?.fileOf(sha);
    if (file) {
      // An object file can seek, which a blob in Git cannot.
      const end = Math.min(file.size, part.offset + part.length) - 1;
      const stream = end < part.offset ? Readable.from([]) : createReadStream(file.path, { start: part.offset, end });
      return { size: file.size, stream };
    }
    const { stdout } = await git(['cat-file', '-s', sha], { cwd: this.dir });
    const size = Number(stdout.toString('utf8').trim());
    const open = () => gitStream(['cat-file', 'blob', sha], { cwd: this.dir });
    return { size, stream: partOf(open, part.offset, part.length) };
  }

  async writeBlob(content: Uint8Array): Promise<string> {
    const { stdout } = await git(['hash-object', '-w', '--stdin'], { cwd: this.dir, input: content });
    return stdout.toString('utf8').trim();
  }

  /** Git streams a file from the disk (exec.ts). With stdin, the full file is in memory. */
  async writeBlobFrom(file: string): Promise<string> {
    const { stdout } = await git(['hash-object', '-w', '--no-filters', '--', file], { cwd: this.dir });
    return stdout.toString('utf8').trim();
  }

  /** A usual blob. LFS content has none until it leaves LFS. Then the blob comes from the object file. */
  private async plainBlob(content: Content): Promise<string> {
    if (content instanceof Uint8Array) return this.writeBlob(content);
    const file = this.lfs?.fileOf(content.sha);
    if (file && !(await this.hasBlob(content.sha))) return this.writeBlobFrom(file.path);
    return content.sha;
  }

  private async hasBlob(sha: string): Promise<boolean> {
    try {
      await git(['cat-file', '-e', `${sha}^{blob}`], { cwd: this.dir });
      return true;
    } catch (e) {
      if (e instanceof GitError) return false;
      throw e;
    }
  }

  /**
   * The paths that go to LFS in the new tree, by its .gitattributes. If the
   * changes contain .gitattributes, its new version applies to the other paths.
   */
  private async lfsTargets(
    changes: readonly IndexChange[],
    from: string | null,
    env: Record<string, string>,
  ): Promise<Set<string>> {
    if (!this.lfs) return new Set();
    const targets = changes.flatMap((c) => (c.op === 'delete' || c.path === ATTRIBUTES ? [] : [c.path]));
    if (targets.length === 0) return new Set();
    const attributes = changes.filter((c) => c.path === ATTRIBUTES || (c.op === 'rename' && c.fromPath === ATTRIBUTES));
    if (attributes.length === 0) return this.lfs.lfsPaths(from, targets);
    let info = '';
    for (const c of attributes) {
      if (c.op === 'delete' || c.op === 'rename') info += `0 ${ZERO_SHA}\t${ATTRIBUTES}\0`;
      if (c.op === 'upsert') info += `100644 ${await this.plainBlob(c.content)}\t${ATTRIBUTES}\0`;
      if (c.op === 'set') info += `${c.mode} ${c.sha}\t${ATTRIBUTES}\0`;
    }
    await git(['update-index', '-z', '--index-info'], { cwd: this.dir, env, input: info });
    const tree = (await git(['write-tree'], { cwd: this.dir, env })).stdout.toString('utf8').trim();
    return this.lfs.lfsPaths(tree, targets);
  }

  /** Makes a commit on `parent` without a working tree (docs/design/api.md, How the service commits, step 3). */
  async buildCommit(opts: BuildCommitOptions): Promise<string> {
    const indexFile = join(this.dir, `vault-collab-index-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: indexFile };
    const from = opts.from === undefined ? opts.parent : opts.from;
    try {
      await git(from ? ['read-tree', from] : ['read-tree', '--empty'], { cwd: this.dir, env });

      const touched = opts.changes.flatMap((c) => (c.op === 'rename' ? [c.fromPath, c.path] : [c.path]));
      const existing = from ? await this.entriesAt(from, touched) : new Map<string, TreeEntry>();
      const lfs = await this.lfsTargets(opts.changes, from, env);
      const lfsView = this.lfs;
      // A sha from a tree, a diff or a device is the sha of the content. The
      // path tells the form in the new tree: an LFS pointer, or a usual blob.
      const blob = (path: string, content: Content) =>
        lfs.has(path) && lfsView ? lfsView.store(content) : this.plainBlob(content);
      const existingBlob = async (path: string, sha: string) =>
        lfs.has(path) && lfsView
          ? (lfsView.pointerOf(sha) ?? (await lfsView.store({ sha, size: 0 })))
          : this.plainBlob({ sha, size: 0 });

      let info = '';
      for (const change of opts.changes) {
        if (change.op === 'upsert') {
          const sha = await blob(change.path, change.content);
          const mode = existing.get(change.path)?.mode ?? '100644';
          info += `${mode} ${sha}\t${change.path}\0`;
        } else if (change.op === 'set') {
          info += `${change.mode} ${await existingBlob(change.path, change.sha)}\t${change.path}\0`;
        } else if (change.op === 'delete') {
          info += `0 ${ZERO_SHA}\t${change.path}\0`;
        } else {
          const from = existing.get(change.fromPath);
          if (!from) throw new Error(`the source of the rename is missing: ${change.fromPath}`);
          const sha = change.content
            ? await blob(change.path, change.content)
            : await existingBlob(change.path, from.sha);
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

  /** Without force, the host accepts only a fast-forward. This is the compare-and-swap of the commit procedure. */
  async push(commit: string): Promise<void> {
    await this.lfs?.beforePush(commit);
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

  /** Makes sure that there is write access (docs/design/accounts.md, Connecting a repo, step 4). */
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
    const probe = { name: 'Vault Collab', email: 'probe@vault-collab.invalid' };
    const { stdout } = await git(['commit-tree', tree, '-m', 'Vault Collab write probe'], {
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

  async hasCommit(sha: string): Promise<boolean> {
    try {
      await git(['cat-file', '-e', `${sha}^{commit}`], { cwd: this.dir });
      return true;
    } catch (e) {
      if (e instanceof GitError) return false;
      throw e;
    }
  }

  /** False when the clone does not have `ancestor`. */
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

  /** The packed and loose objects, and the LFS objects, in bytes. */
  async packedSize(): Promise<number> {
    const { stdout } = await git(['count-objects', '-v'], { cwd: this.dir });
    let kib = 0;
    for (const line of stdout.toString('utf8').split('\n')) {
      const [key, value] = line.split(': ');
      if (key === 'size' || key === 'size-pack') kib += Number(value);
    }
    return kib * 1024 + (await folderSize(join(this.dir, 'lfs', 'objects')));
  }
}

/** 0 if the folder does not exist. */
async function folderSize(dir: string): Promise<number> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => []);
  let total = 0;
  for (const e of entries) if (e.isFile()) total += (await stat(join(e.parentPath, e.name))).size;
  return total;
}

function isRejection(e: GitError): boolean {
  const text = `${e.stdout}\n${e.stderr}`;
  return /^!/m.test(e.stdout) || /\[rejected\]|fetch first|non-fast-forward/.test(text);
}

/**
 * Each entry is "<mode> <type> <sha> <size>\t<path>\0".
 *
 * Entries with a path that is not valid are not in the result. Thus no tree,
 * blob read or share contains them. All persons with push access can write tree
 * entries with the name `..` or `.git`, or with a backslash, and a host that
 * does not run fsck accepts them. Without this check, such an entry goes to a
 * recipient as `../file`, outside the shared folder.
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
    entries.push({ path: path.normalize('NFC'), gitPath: path, mode, sha, size: Number(size) });
  }
  return entries;
}

/**
 * Git cannot seek in a blob. Thus this function reads and discards the bytes
 * before the part. The end of the loop ends git. Git starts at the first read.
 * Thus a stream without a reader leaves no process.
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
