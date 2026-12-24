import {
  type DeletedFile,
  type DeletedResponse,
  type FileHistoryResponse,
  type HistoryChange,
  ignoreMatcher,
  type RestoreFile,
  type RestoreResponse,
  type SavedCommit,
  type SavedCommitsResponse,
} from '@vault-collab/shared';
import { conflict, forbidden, notFound } from '../errors.ts';
import type { CheckedChange } from '../git/commit.ts';
import { fileVersions, LOST_REF, type LoggedChange, log } from '../git/history.ts';
import { POINTER_MAX_BYTES, parsePointer } from '../git/lfs.ts';
import type { BareRepo, TreeEntry } from '../git/repo.ts';
import { mergeBlobs } from '../git/work.ts';
import type { RepoManager } from '../repos.ts';
import type { Mounts, ResolvedMount } from './mounts.ts';

// The file history, restore and undo, for owners (docs/design/history.md). A
// restore and an undo change only the working copy, as a device does.

const MAX_VERSIONS = 200;
const MAX_DELETED = 500;
const MAX_COMMITS = 50;
/** For each commit in the list of saves. The first import of a vault can have thousands. */
const MAX_LISTED_FILES = 100;

export interface HistoryParts {
  repos: RepoManager;
  mounts: Mounts;
}

const CHANGES: Record<LoggedChange['status'], HistoryChange> = {
  A: 'added',
  M: 'changed',
  D: 'deleted',
  R: 'renamed',
};

/** Two paths with the same key are one file on macOS and Windows. */
const nameKey = (path: string) => path.normalize('NFC').toLowerCase();
const nfc = (path: string) => path.normalize('NFC');

/** A recipient never gets the history (docs/design.md, Non-goals). */
function requireOwner(r: ResolvedMount): void {
  if (r.share) throw forbidden('only the owners of a repo have access to its history');
}

interface Heads {
  repo: BareRepo;
  /** The commit of the working copy. */
  work: string;
  branch: string | null;
  /** The branch before the last force push, if the branch does not contain it. */
  lost: string | null;
}

/** Null if the repo has no files yet. */
async function headsOf({ repos }: HistoryParts, r: ResolvedMount): Promise<Heads | null> {
  const { repo, head } = await repos.fresh(r.repo);
  if (!head) return null;
  const branch = await repo.parentOf(head);
  const lost = await repo.resolve(LOST_REF);
  const isLost = lost !== null && !(branch && (await repo.isAncestor(lost, branch)));
  return { repo, work: head, branch, lost: isLost ? lost : null };
}

const saved = (h: Heads): string[] => [h.branch, h.lost].filter((c) => c !== null);

/**
 * Only commits of the branch, also of the branch before a force push. Thus a
 * request cannot read a different branch of the repo.
 */
async function requireCommit(h: Heads, commit: string): Promise<void> {
  for (const head of saved(h)) if (await h.repo.isAncestor(commit, head)) return;
  throw notFound('commit_not_found');
}

/**
 * By the blob sha. The sha of a pointer of Git LFS that the service does not know
 * yet gives the size of its content, and not the size of the pointer.
 */
async function contentSizes(repo: BareRepo, shas: readonly (string | null)[]): Promise<Map<string, number>> {
  const sizes = await repo.blobSizes(shas.filter((sha) => sha !== null));
  const small = [...sizes].filter(([sha, size]) => size < POINTER_MAX_BYTES && repo.shown(sha) === sha);
  for (const [sha, bytes] of await repo.readBlobs(small.map(([sha]) => sha))) {
    const pointer = parsePointer(bytes);
    if (pointer) sizes.set(sha, pointer.size);
  }
  return sizes;
}

/**
 * Gets the content of old files from Git LFS. Returns the Git paths of the files
 * that LFS does not give. Their pointer must not go to the devices as the content.
 */
async function withoutContent(
  repo: BareRepo,
  commit: string,
  files: readonly { gitPath: string; sha: string }[],
): Promise<Set<string>> {
  const missing = new Set<string>();
  const { lfs } = repo;
  if (!lfs) return missing;
  const paths = await lfs.lfsPaths(
    commit,
    files.map((f) => f.gitPath),
  );
  if (paths.size === 0) return missing;
  await lfs.fetchOld(commit, [...paths]);
  // A sha that the service now knows as a pointer is not that of a content.
  const open = files.filter((f) => paths.has(f.gitPath) && repo.shown(f.sha) === f.sha && !lfs.fileOf(f.sha));
  const sizes = await repo.blobSizes(open.map((f) => f.sha));
  for (const { gitPath, sha } of open) {
    if ((sizes.get(sha) ?? 0) < POINTER_MAX_BYTES && parsePointer(await repo.readBlob(sha))) missing.add(gitPath);
  }
  return missing;
}

/** The file in an old commit, with its content from Git LFS. Undefined if the commit does not have it. */
async function oldEntry(repo: BareRepo, commit: string, path: string): Promise<TreeEntry | undefined> {
  const gitPath = (await repo.gitPaths(commit, [path])).get(path)!;
  const read = async () => (await repo.entriesAt(commit, [gitPath])).get(gitPath);
  const entry = await read();
  if (!entry) return undefined;
  if ((await withoutContent(repo, commit, [entry])).size > 0)
    throw conflict('lfs_missing', `Git LFS does not give the content of ${path}`);
  return read();
}

// --- the lists --------------------------------------------------------------------

export async function fileHistory(p: HistoryParts, r: ResolvedMount, mountPath: string): Promise<FileHistoryResponse> {
  requireOwner(r);
  const path = p.mounts.toRepo(r, mountPath);
  const h = await headsOf(p, r);
  if (!h) return { current: null, versions: [], more: false };
  const { repo } = h;
  const entry = (await repo.entriesAt(h.work, [path])).get(path);
  const heads = saved(h);
  // The branch can have the name in a different form of Unicode.
  const gitPath = entry?.gitPath ?? (await repo.gitPaths(heads[0] ?? null, [path])).get(path)!;
  const found = heads.length > 0 ? await fileVersions(repo, heads, gitPath, MAX_VERSIONS + 1) : [];
  const versions = found.slice(0, MAX_VERSIONS);
  const sizes = await contentSizes(
    repo,
    versions.map((v) => v.sha),
  );
  return {
    current: entry ? { sha: entry.sha, size: entry.size } : null,
    versions: versions.map(({ commit, author, at, subject, change, gitPath, sha }) => ({
      commit,
      author,
      at: new Date(at).toISOString(),
      message: subject,
      change: CHANGES[change],
      path: nfc(gitPath),
      sha,
      size: sha === null ? null : (sizes.get(sha) ?? null),
    })),
    more: found.length > MAX_VERSIONS,
  };
}

/**
 * The files that are not in the working copy now, the last deleted file first: an
 * unsaved deletion, the files that a force push removed, and the deletions in the
 * history. A file that moved without a change is not in the list.
 */
export async function deletedFiles(p: HistoryParts, r: ResolvedMount): Promise<DeletedResponse> {
  requireOwner(r);
  const h = await headsOf(p, r);
  if (!h) return { files: [], more: false };
  const { repo } = h;
  const taken = new Set((await repo.listTree(h.work)).map((e) => nameKey(e.path)));
  const inMount = p.mounts.inMount(r);
  const files: (Omit<DeletedFile, 'size'> & { sha: string })[] = [];
  const add = (file: Omit<DeletedFile, 'size'> & { sha: string }) => {
    const key = nameKey(file.path);
    if (taken.has(key) || !inMount(file.path)) return;
    taken.add(key);
    files.push(file);
  };
  if (h.branch) {
    const changers = p.repos.changers(r.repo.id);
    const moved = new Set((await repo.renames(h.branch, h.work)).values());
    for (const c of await repo.diff(h.branch, h.work)) {
      if (c.newSha !== null || c.oldSha === null || moved.has(c.path)) continue;
      const by = changers.get(c.path)?.[0];
      const at = by?.changed_at ?? null;
      add({ path: c.path, commit: h.branch, reason: 'unsaved', author: by?.username ?? null, at, sha: c.oldSha });
    }
  }
  if (h.lost) {
    for (const c of await repo.diff(h.lost, h.branch ?? h.work)) {
      if (c.newSha !== null || c.oldSha === null) continue;
      add({ path: c.path, commit: h.lost, reason: 'force-push', author: null, at: null, sha: c.oldSha });
    }
  }
  let more = files.length > MAX_DELETED;
  if (h.branch && !more) {
    history: for await (const c of log(repo, [h.branch], ['-M100%', '--diff-filter=D'])) {
      if (!c.parent) continue;
      const at = new Date(c.at).toISOString();
      for (const { gitPath, oldSha } of c.changes) {
        if (oldSha === null) continue;
        if (files.length > MAX_DELETED) {
          more = true;
          break history;
        }
        add({ path: nfc(gitPath), commit: c.parent, reason: 'saved', author: c.author, at, sha: oldSha });
      }
    }
  }
  const listed = files.slice(0, MAX_DELETED);
  const sizes = await contentSizes(
    repo,
    listed.map((f) => f.sha),
  );
  return { files: listed.map((f) => ({ ...f, size: sizes.get(f.sha) ?? null })), more };
}

/** The last commits of the branch, for Undo. */
export async function savedCommits(p: HistoryParts, r: ResolvedMount): Promise<SavedCommitsResponse> {
  requireOwner(r);
  const h = await headsOf(p, r);
  if (!h?.branch) return { commits: [] };
  const commits: SavedCommit[] = [];
  const options = ['-M100%', '--diff-merges=first-parent', '--first-parent', `--max-count=${MAX_COMMITS}`];
  for await (const c of log(h.repo, [h.branch], options)) {
    const files = c.changes.map((ch) => ({ path: nfc(ch.gitPath), change: CHANGES[ch.status] }));
    commits.push({
      commit: c.commit,
      author: c.author,
      at: new Date(c.at).toISOString(),
      message: c.subject,
      files: files.slice(0, MAX_LISTED_FILES),
      file_count: files.length,
      can_undo: c.parent !== null && files.length > 0,
    });
  }
  return { commits };
}

/** The clone and the sha for a read of one file in an old commit. */
export async function oldBlob(
  p: HistoryParts,
  r: ResolvedMount,
  commit: string,
  mountPath: string,
): Promise<{ repo: BareRepo; sha: string }> {
  requireOwner(r);
  const path = p.mounts.toRepo(r, mountPath);
  const h = await headsOf(p, r);
  if (!h) throw notFound('commit_not_found');
  await requireCommit(h, commit);
  const entry = await oldEntry(h.repo, commit, path);
  if (!entry) throw notFound('file_not_in_commit');
  return { repo: h.repo, sha: entry.sha };
}

// --- changes of the working copy ------------------------------------------------------

/** The changes of one restore or undo. */
class Plan {
  readonly changes: CheckedChange[] = [];
  /** Repo paths that do not change. */
  readonly kept: string[] = [];
  /** The path of each file after the changes, by its name key. */
  private readonly names: Map<string, string>;
  private readonly ignored: (path: string) => boolean;

  constructor(files: readonly TreeEntry[], ignored: (path: string) => boolean) {
    this.names = new Map(files.map((e) => [nameKey(e.path), e.path]));
    this.ignored = ignored;
  }

  /**
   * False if the ignore list has the path, if only the letter case is different
   * to a file that is there, or if one of the two is now a folder and the other
   * a file. Git then removes the files that are there. `from` moves to the path.
   */
  private accepts(path: string, from = path): boolean {
    if (this.ignored(path)) return false;
    const key = nameKey(path);
    const there = this.names.get(key);
    if (there !== undefined && there !== path && there !== from) return false;
    for (let i = key.indexOf('/'); i > 0; i = key.indexOf('/', i + 1))
      if (this.names.has(key.slice(0, i))) return false;
    for (const name of this.names.keys()) if (name.startsWith(`${key}/`)) return false;
    return true;
  }

  delete(path: string, sha: string): void {
    if (this.ignored(path)) {
      this.kept.push(path);
      return;
    }
    this.names.delete(nameKey(path));
    this.changes.push({ op: 'delete', path, sha });
  }

  /** `current` is the file that is there now. */
  put(path: string, content: Uint8Array | { sha: string; size: number }, current: TreeEntry | undefined): void {
    if (!this.accepts(path)) {
      this.kept.push(path);
      return;
    }
    this.names.set(nameKey(path), path);
    if (current) this.changes.push({ op: 'update', path, sha: current.sha, content });
    else this.changes.push({ op: 'create', path, content });
  }

  move(from: string, to: string, current: TreeEntry, content?: Uint8Array | { sha: string; size: number }): void {
    if (this.ignored(from) || !this.accepts(to, from)) {
      this.kept.push(from);
      return;
    }
    this.names.delete(nameKey(from));
    this.names.set(nameKey(to), to);
    this.changes.push({ op: 'rename', fromPath: from, path: to, sha: current.sha, ...(content ? { content } : {}) });
  }
}

async function planFor(repo: BareRepo, work: string, r: ResolvedMount): Promise<Plan> {
  const ignored = ignoreMatcher(r.repo.ignore);
  // With an old .gitattributes, the files in LFS stay pointers without their rule.
  return new Plan(await repo.listTree(work), (path) => path === '.gitattributes' || ignored(path));
}

async function result(p: HistoryParts, r: ResolvedMount, head: string | null, plan: Plan | null) {
  await p.mounts.refreshShares(r.repo);
  return { head, changed: plan?.changes.length ?? 0, kept: plan?.kept ?? [] } satisfies RestoreResponse;
}

/** Each file gets its content from an old commit, as an unsaved change by `userId`. */
export async function restoreFiles(
  p: HistoryParts,
  r: ResolvedMount,
  files: readonly RestoreFile[],
  userId: number,
): Promise<RestoreResponse> {
  requireOwner(r);
  const h = await headsOf(p, r);
  if (!h) throw notFound('commit_not_found');
  for (const commit of new Set(files.map((f) => f.commit))) await requireCommit(h, commit);
  // Before the lock of the repo, because Git LFS possibly must download the content.
  const wanted = new Map<string, TreeEntry>();
  for (const f of files) {
    const entry = await oldEntry(h.repo, f.commit, p.mounts.toRepo(r, f.from_path ?? f.path));
    if (!entry) throw notFound('file_not_in_commit');
    wanted.set(p.mounts.toRepo(r, f.path), entry);
  }
  let plan: Plan | null = null;
  const head = await p.repos.restage(r.repo, userId, async (repo, work) => {
    plan = await planFor(repo, work, r);
    const now = await repo.entriesAt(work, [...wanted.keys()]);
    for (const [path, { sha, size }] of wanted) {
      const current = now.get(path);
      if (current?.sha !== sha) plan.put(path, { sha, size }, current);
    }
    return plan.changes;
  });
  return result(p, r, head, plan);
}

/**
 * Takes the changes of one commit back, as `git revert`, but as an unsaved
 * change. A later edit of the same file stays: the two merge, or the file does
 * not change and is in `kept`.
 */
export async function undoCommit(
  p: HistoryParts,
  r: ResolvedMount,
  commit: string,
  userId: number,
): Promise<RestoreResponse> {
  requireOwner(r);
  const h = await headsOf(p, r);
  if (!h) throw notFound('commit_not_found');
  await requireCommit(h, commit);
  const parent = await h.repo.parentOf(commit);
  if (!parent) throw conflict('first_commit', 'the first commit of a repo has no earlier state');
  const before = (await h.repo.diff(parent, commit)).flatMap(({ gitPath, oldSha }) =>
    oldSha ? [{ gitPath, sha: oldSha }] : [],
  );
  const missing = await withoutContent(h.repo, parent, before);
  const inMount = p.mounts.inMount(r);
  let plan: Plan | null = null;
  const head = await p.repos.restage(r.repo, userId, async (repo, work) => {
    plan = await planFor(repo, work, r);
    // Again, because the service now knows more content of Git LFS.
    const all = (await repo.diff(parent, commit)).filter((c) => inMount(c.path));
    plan.kept.push(...all.filter((c) => missing.has(c.gitPath)).map((c) => c.path));
    const changes = all.filter((c) => !missing.has(c.gitPath));
    const sizes = await repo.blobSizes(changes.flatMap((c) => (c.oldSha ? [c.oldSha] : [])));
    const old = (sha: string) => ({ sha, size: sizes.get(sha) ?? 0 });
    const now = await repo.entriesAt(
      work,
      changes.map((c) => c.path),
    );
    const byPath = new Map(changes.map((c) => [c.path, c]));
    const moved = new Set<string>();
    // A file that moved goes back with the edits after the move.
    for (const [to, from] of await repo.renames(parent, commit)) {
      const [after, source, current] = [byPath.get(to), byPath.get(from), now.get(to)];
      if (!after?.newSha || !source?.oldSha || !current || now.has(from)) continue;
      moved.add(to).add(from);
      if (current.sha === after.newSha) {
        const same = source.oldSha === after.newSha;
        plan.move(to, from, current, same ? undefined : old(source.oldSha));
        continue;
      }
      const merged = await mergeBlobs(repo, to, after.newSha, current.sha, source.oldSha);
      if (merged) plan.move(to, from, current, merged);
      else plan.kept.push(to);
    }
    // First the deletions. Thus a file can get the name of a deleted file with a different letter case.
    const order = [...changes].sort((a, b) => Number(a.oldSha !== null) - Number(b.oldSha !== null));
    for (const { path, oldSha, newSha } of order) {
      if (moved.has(path)) continue;
      const current = now.get(path);
      if ((current?.sha ?? null) === oldSha) continue;
      if ((current?.sha ?? null) === newSha) {
        if (oldSha === null) plan.delete(path, current!.sha);
        else plan.put(path, old(oldSha), current);
        continue;
      }
      const merged = current && oldSha && newSha ? await mergeBlobs(repo, path, newSha, current.sha, oldSha) : null;
      if (merged) plan.put(path, merged, current);
      // A user deleted the file after this commit, or edited it.
      else plan.kept.push(path);
    }
    return plan.changes;
  });
  return result(p, r, head, plan);
}
