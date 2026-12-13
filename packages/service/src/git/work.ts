import { conflictPath, mergeCanvas, mergeClean } from '@vault-colab/shared';
import { type CheckedChange, toIndexChange, verifyExpectations } from './commit.ts';
import { type BareRepo, type Identity, type IndexChange, type TreeChange, type TreeEntry, WORK_REF } from './repo.ts';

// The working copy (design doc: Working copy and Save). All the changes that a
// device syncs go into one commit at WORK_REF. The parent of this commit is the
// branch head on which it is based. The difference from that parent is the
// unsaved changes. A save commits a part of them to the branch. This code has
// no lock and does not use the database. RepoManager does this, and calls these
// functions with the lock of the repo.

export interface WorkCopy {
  /** The commit of the working copy. Null while the repo has no branch head and no changes. */
  commit: string | null;
  /** The branch head on which it is based. Null if it started on an empty branch. */
  base: string | null;
}

const WORK_MESSAGE = 'Vault Colab working copy\n\nChanges synced but not saved yet.';

/**
 * When the branch and the working copy changed the same file, files of these
 * types are merged. Canvases merge by card.
 */
const MERGEABLE = /\.(md|txt|canvas)$/i;
const CANVAS = /\.canvas$/i;

/** The working copy. If there is none, it starts at the branch head. */
export async function currentWork(repo: BareRepo, head: string | null, ident: Identity): Promise<WorkCopy> {
  const commit = await repo.resolve(WORK_REF);
  if (commit) return { commit, base: await repo.parentOf(commit) };
  if (!head) return { commit: null, base: null };
  const started = await repo.commitTree(await repo.treeOf(head), head, WORK_MESSAGE, ident, ident);
  await repo.setRef(WORK_REF, started);
  return { commit: started, base: head };
}

/** The paths that the working copy changed against its base: the unsaved paths. */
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
 * (design doc: "When the branch moves"). These are the rules for each path:
 *
 * - The branch did not change it: the unsaved version stays.
 * - The two sides made the same change: the path is no longer unsaved.
 * - One side edited it and the other deleted it: the edit has priority.
 * - The two sides changed the text: the texts merge. If this is not possible,
 *   the version of the branch stays at the path, and the unsaved version
 *   becomes a conflict copy.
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
    unsaved.map((c) => c.path),
  );
  const changes: IndexChange[] = [];
  const taken = new Set<string>();
  for (const c of unsaved) {
    const branchSha = atHead.get(c.path)?.sha ?? null;
    if (branchSha === c.oldSha) {
      // The branch did not change it: it is still unsaved.
      changes.push(
        c.newSha ? { op: 'set', path: c.path, mode: c.newMode!, sha: c.newSha } : { op: 'delete', path: c.path },
      );
    } else if (branchSha === c.newSha || c.newSha === null) {
      // The two sides are the same, or it was deleted here while the branch edited it: use the version of the branch.
    } else if (branchSha === null) {
      // Deleted on the branch and edited here: the edit has priority.
      changes.push({ op: 'set', path: c.path, mode: c.newMode!, sha: c.newSha });
    } else {
      const merged = await mergeBlobs(repo, c.path, c.oldSha, c.newSha, branchSha);
      if (merged !== null) {
        changes.push({ op: 'upsert', path: c.path, content: merged });
        continue;
      }
      // The two sides changed the same lines, or the file cannot be merged: keep the two versions.
      for (let attempt = 0; ; attempt++) {
        const copy = conflictPath(c.path, opts.label(c.path), opts.now, attempt);
        if (taken.has(copy) || (await repo.entriesAt(head, [copy])).has(copy)) continue;
        taken.add(copy);
        changes.push({ op: 'set', path: copy, mode: c.newMode!, sha: c.newSha });
        break;
      }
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

async function mergeBlobs(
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
 * Applies the changes of a device to the working copy, and compares each
 * expected sha with it (design doc: Syncing against it). Throws ConflictError.
 */
export async function stage(
  repo: BareRepo,
  work: WorkCopy,
  changes: readonly CheckedChange[],
  ident: Identity,
): Promise<WorkCopy> {
  await verifyExpectations(repo, work.commit, changes);
  const commit = await repo.buildCommit({
    parent: work.base,
    from: work.commit,
    changes: changes.map(toIndexChange),
    author: ident,
    committer: ident,
    message: WORK_MESSAGE,
  });
  await repo.setRef(WORK_REF, commit);
  return { commit, base: work.base };
}

/**
 * Reverts unsaved paths in the working copy to the version on the branch. This
 * removes an added file, and restores a changed or deleted file (TODO: What the
 * next Save commits, "Revert a file").
 */
export async function revert(
  repo: BareRepo,
  work: WorkCopy,
  changes: readonly TreeChange[],
  ident: Identity,
): Promise<WorkCopy> {
  const old = work.base
    ? await repo.entriesAt(
        work.base,
        changes.map((c) => c.path),
      )
    : new Map<string, TreeEntry>();
  const commit = await repo.buildCommit({
    parent: work.base,
    from: work.commit,
    changes: changes.map((c): IndexChange => {
      const entry = old.get(c.path);
      return entry ? { op: 'set', path: c.path, mode: entry.mode, sha: entry.sha } : { op: 'delete', path: c.path };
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
 * Commits a part of the unsaved changes to the branch and pushes it, never with
 * force. After that, the new commit is the base of the working copy, which does
 * not change. Throws PushRejectedError when the branch changed on the host at
 * the same time.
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
        c.newSha ? { op: 'set', path: c.path, mode: c.newMode!, sha: c.newSha } : { op: 'delete', path: c.path },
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
