import { conflictPath, mergeCanvas, mergeClean } from '@vault-colab/shared';
import { type CheckedChange, toIndexChange, verifyExpectations } from './commit.ts';
import { type BareRepo, type Identity, type IndexChange, type TreeChange, type TreeEntry, WORK_REF } from './repo.ts';

// The working copy (design doc: Working copy and Save): every change a device
// syncs goes into one commit at WORK_REF, whose parent is the branch head it
// is based on. Its difference to that parent is what is unsaved; a save
// commits part of it to the branch. Nothing here takes a lock or touches the
// database: RepoManager does, and calls these with the repo's lock held.

export interface WorkCopy {
  /** The working copy's commit; null while the repo has neither a branch head nor any change. */
  commit: string | null;
  /** The branch head it is based on; null when it was started on an empty branch. */
  base: string | null;
}

const WORK_MESSAGE = 'Vault Colab working copy\n\nChanges synced but not saved yet.';

/** Files of these kinds are merged when the branch and the working copy both changed them: canvases by card. */
const MERGEABLE = /\.(md|txt|canvas)$/i;
const CANVAS = /\.canvas$/i;

/** The working copy, started at the branch head when there is none yet. */
export async function currentWork(repo: BareRepo, head: string | null, ident: Identity): Promise<WorkCopy> {
  const commit = await repo.resolve(WORK_REF);
  if (commit) return { commit, base: await repo.parentOf(commit) };
  if (!head) return { commit: null, base: null };
  const started = await repo.commitTree(await repo.treeOf(head), head, WORK_MESSAGE, ident, ident);
  await repo.setRef(WORK_REF, started);
  return { commit: started, base: head };
}

/** The paths the working copy changed against its base: the unsaved ones. */
export async function unsavedChanges(repo: BareRepo, work: WorkCopy): Promise<TreeChange[]> {
  return work.commit ? repo.diff(work.base, work.commit) : [];
}

export interface FollowOptions {
  ident: Identity;
  /** The username in a conflict copy's name: who changed the unsaved version most. */
  label: (path: string) => string;
  now: Date;
}

/**
 * Move the working copy onto a new branch head, keeping what is unsaved
 * (design doc: "When the branch moves"). A path the branch did not change
 * keeps its unsaved version; one both changed alike stops being unsaved; an
 * edit wins over a delete; text both changed is merged, or else the branch's
 * version stays at the path and the unsaved one becomes a conflict copy.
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
      // The branch left it alone: still unsaved.
      changes.push(
        c.newSha ? { op: 'set', path: c.path, mode: c.newMode!, sha: c.newSha } : { op: 'delete', path: c.path },
      );
    } else if (branchSha === c.newSha || c.newSha === null) {
      // The same on both sides, or deleted here while the branch edited it: the branch's version.
    } else if (branchSha === null) {
      // Deleted on the branch, edited here: the edit wins.
      changes.push({ op: 'set', path: c.path, mode: c.newMode!, sha: c.newSha });
    } else {
      const merged = await mergeBlobs(repo, c.path, c.oldSha, c.newSha, branchSha);
      if (merged !== null) {
        changes.push({ op: 'upsert', path: c.path, content: merged });
        continue;
      }
      // Both changed the same lines, or a file that is not merged: keep both.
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
 * Apply a device's changes to the working copy, checking each expected sha
 * against it (design doc: Syncing against it). Throws ConflictError.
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
 * Put unsaved paths back as they are on the branch, in the working copy:
 * an added file goes, a changed or deleted one comes back (TODO: What the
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
  /** The unsaved changes to commit; the working copy must be based on the branch head. */
  changes: readonly TreeChange[];
  author: Identity;
  committer: Identity;
  message: string;
  ident: Identity;
}

/**
 * Commit part of the unsaved changes to the branch and push it, never with
 * force; then base the working copy, unchanged, on the new commit. Throws
 * PushRejectedError when the branch moved on the host meanwhile.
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
