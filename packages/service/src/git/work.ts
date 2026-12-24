import { conflictPath, mergeCanvas, mergeClean } from '@vault-collab/shared';
import { type CheckedChange, toIndexChange, verifyExpectations } from './commit.ts';
import { type BareRepo, type Identity, type IndexChange, type TreeChange, type TreeEntry, WORK_REF } from './repo.ts';

// The working copy (docs/design/working-copy.md): one commit at WORK_REF. Its
// difference from its parent, the branch head, is the unsaved changes. This
// code has no lock and does not use the database. RepoManager does this, and
// calls these functions with the lock of the repo.

export interface WorkCopy {
  /** Null while the repo has no branch head and no changes. */
  commit: string | null;
  /** The branch head on which it is based. Null if it started on an empty branch. */
  base: string | null;
}

const WORK_MESSAGE = 'Vault Collab working copy\n\nChanges synced but not saved yet.';

/** Files of these types are merged when the branch and the working copy changed the same file. */
const MERGEABLE = /\.(md|txt|canvas)$/i;
const CANVAS = /\.canvas$/i;

/** If there is no working copy, it starts at the branch head. */
export async function currentWork(repo: BareRepo, head: string | null, ident: Identity): Promise<WorkCopy> {
  const commit = await repo.resolve(WORK_REF);
  if (commit) return { commit, base: await repo.parentOf(commit) };
  if (!head) return { commit: null, base: null };
  const started = await repo.commitTree(await repo.treeOf(head), head, WORK_MESSAGE, ident, ident);
  await repo.setRef(WORK_REF, started);
  return { commit: started, base: head };
}

export async function unsavedChanges(repo: BareRepo, work: WorkCopy): Promise<TreeChange[]> {
  return work.commit ? repo.diff(work.base, work.commit) : [];
}

export interface FollowOptions {
  ident: Identity;
  /** The username in the name of a conflict copy: the user who changed the unsaved version the most. */
  label: (path: string) => string;
  now: Date;
}

/**
 * Moves the working copy to a new branch head and keeps the unsaved changes
 * (docs/design/working-copy.md, When the branch moves).
 */
export async function followBranch(
  repo: BareRepo,
  work: WorkCopy,
  head: string,
  opts: FollowOptions,
): Promise<WorkCopy> {
  if (work.base === head && work.commit) return work;
  const unsaved = await unsavedChanges(repo, work);
  const atHead = await repo.entriesAt(
    head,
    unsaved.map((c) => c.gitPath),
  );
  const changes: IndexChange[] = [];
  // Null until there is a conflict copy. The copies of an earlier move of the
  // branch are only in the working copy.
  let taken: Set<string> | null = null;
  for (const c of unsaved) {
    const onBranch = atHead.get(c.gitPath);
    const branchSha = onBranch?.sha ?? null;
    const path = onBranch?.gitPath ?? c.gitPath;
    if (branchSha === c.oldSha) {
      // The branch did not change it: it is still unsaved.
      changes.push(c.newSha ? { op: 'set', path, mode: c.newMode!, sha: c.newSha } : { op: 'delete', path });
    } else if (branchSha === c.newSha || c.newSha === null) {
      // The two sides are the same, or it was deleted here while the branch edited it: use the version of the branch.
    } else if (branchSha === null) {
      // Deleted on the branch and edited here: the edit has priority.
      changes.push({ op: 'set', path, mode: c.newMode!, sha: c.newSha });
    } else {
      const merged = await mergeBlobs(repo, c.path, c.oldSha, c.newSha, branchSha);
      if (merged !== null) {
        changes.push({ op: 'upsert', path, content: merged });
        continue;
      }
      // The two sides changed the same lines, or the file cannot be merged: keep the two versions.
      taken ??= new Set(
        [...(await repo.listTree(head)), ...(await repo.listTree(work.commit!))].map((e) => nameKey(e.path)),
      );
      let attempt = 0;
      let copy: string;
      do copy = conflictPath(c.path, opts.label(c.path), opts.now, attempt++);
      while (taken.has(nameKey(copy)));
      taken.add(nameKey(copy));
      const copyPath = (await repo.gitPaths(head, [copy])).get(copy)!;
      changes.push({ op: 'set', path: copyPath, mode: c.newMode!, sha: c.newSha });
    }
  }
  const commit = await repo.buildCommit({
    parent: head,
    changes,
    author: opts.ident,
    committer: opts.ident,
    message: WORK_MESSAGE,
  });
  await repo.setRef(WORK_REF, commit);
  return { commit, base: head };
}

/** Two paths with the same key are one file on macOS and Windows. */
const nameKey = (path: string) => path.toLowerCase();

/** Null if the changes have a conflict, or if files of this type do not merge. */
export async function mergeBlobs(
  repo: BareRepo,
  path: string,
  base: string | null,
  local: string,
  remote: string,
): Promise<Uint8Array | null> {
  if (!MERGEABLE.test(path)) return null;
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  try {
    const text = async (sha: string | null) => (sha ? utf8.decode(await repo.readBlob(sha)) : '');
    const merge = CANVAS.test(path) ? mergeCanvas : mergeClean;
    const merged = merge(await text(base), await text(local), await text(remote));
    return merged === null ? null : new TextEncoder().encode(merged);
  } catch {
    return null; // not UTF-8
  }
}

/**
 * Compares each expected sha with the working copy
 * (docs/design/working-copy.md, Syncing against it). Throws ConflictError.
 */
export async function stage(
  repo: BareRepo,
  work: WorkCopy,
  changes: readonly CheckedChange[],
  ident: Identity,
): Promise<WorkCopy> {
  await verifyExpectations(repo, work.commit, changes);
  const gitPaths = await repo.gitPaths(
    work.commit,
    changes.flatMap((c) => (c.op === 'rename' ? [c.fromPath, c.path] : [c.path])),
  );
  const inGit = (c: CheckedChange): CheckedChange =>
    c.op === 'rename'
      ? { ...c, fromPath: gitPaths.get(c.fromPath)!, path: gitPaths.get(c.path)! }
      : { ...c, path: gitPaths.get(c.path)! };
  const commit = await repo.buildCommit({
    parent: work.base,
    from: work.commit,
    changes: changes.map((c) => toIndexChange(inGit(c))),
    author: ident,
    committer: ident,
    message: WORK_MESSAGE,
  });
  await repo.setRef(WORK_REF, commit);
  return { commit, base: work.base };
}

/** Changes unsaved paths back to the version on the branch. */
export async function revert(
  repo: BareRepo,
  work: WorkCopy,
  changes: readonly TreeChange[],
  ident: Identity,
): Promise<WorkCopy> {
  const old = work.base
    ? await repo.entriesAt(
        work.base,
        changes.map((c) => c.gitPath),
      )
    : new Map<string, TreeEntry>();
  const commit = await repo.buildCommit({
    parent: work.base,
    from: work.commit,
    changes: changes.map((c): IndexChange => {
      const entry = old.get(c.gitPath);
      return entry?.gitPath === c.gitPath
        ? { op: 'set', path: c.gitPath, mode: entry.mode, sha: entry.sha }
        : { op: 'delete', path: c.gitPath };
    }),
    author: ident,
    committer: ident,
    message: WORK_MESSAGE,
  });
  await repo.setRef(WORK_REF, commit);
  return { commit, base: work.base };
}

export interface SaveOptions {
  /** The unsaved changes to commit. The working copy must be based on the branch head. */
  changes: readonly TreeChange[];
  author: Identity;
  committer: Identity;
  message: string;
  ident: Identity;
}

/**
 * Commits a part of the unsaved changes to the branch. After that, the new commit
 * is the base of the working copy, which does not change. Throws
 * PushRejectedError when the branch changed on the host at the same time.
 */
export async function save(
  repo: BareRepo,
  work: WorkCopy,
  opts: SaveOptions,
): Promise<{ work: WorkCopy; commit: string }> {
  const commit = await repo.buildCommit({
    parent: work.base,
    changes: opts.changes.map(
      (c): IndexChange =>
        c.newSha ? { op: 'set', path: c.gitPath, mode: c.newMode!, sha: c.newSha } : { op: 'delete', path: c.gitPath },
    ),
    author: opts.author,
    committer: opts.committer,
    message: opts.message,
  });
  await repo.push(commit);
  const rebased = await repo.commitTree(await repo.treeOf(work.commit!), commit, WORK_MESSAGE, opts.ident, opts.ident);
  await repo.setRef(WORK_REF, rebased);
  return { work: { commit: rebased, base: commit }, commit };
}
