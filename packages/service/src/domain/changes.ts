import { type ChangeOp, caseCollisions, ignoreMatcher, LIMITS, toMountPath, toRepoPath } from '@vault-colab/shared';
import type { Config } from '../config.ts';
import { badRequest, conflict, HttpError } from '../errors.ts';
import { type CheckedChange, ConflictError } from '../git/commit.ts';
import { mib } from '../http/context.ts';
import type { RepoManager } from '../repos.ts';
import type { Mounts, ResolvedMount } from './mounts.ts';

// A device's changes into the working copy (design doc: Syncing against the
// working copy, Commit request): decoded, mapped into the repo under the
// access rules, checked, and staged.

/**
 * Apply a device's changes to a writable mount: its new head. Refused
 * whole when a file is too large, a path appears twice, two paths would
 * differ only in letter case (Access rules, step 6), a shared folder would
 * lose its last file, or a file changed in between (409 conflict, with the
 * mount paths). Changes to paths on the repo's ignore list are dropped.
 */
export async function applyChanges(
  { repos, mounts, config }: { repos: RepoManager; mounts: Mounts; config: Config },
  r: ResolvedMount,
  ops: ChangeOp[],
  userId: number,
): Promise<{ head: string | null }> {
  let total = 0;
  const decode = (b64: string, path: string) => {
    const buf = Buffer.from(b64, 'base64');
    if (buf.length > config.maxFileBytes) {
      throw new HttpError(413, 'file_too_large', `${path} is larger than ${mib(config.maxFileBytes)}`);
    }
    total += buf.length;
    return new Uint8Array(buf);
  };
  const toRepo = (mountPath: string) => mounts.toRepo(r, mountPath);
  const changes: CheckedChange[] = ops.map((ch: ChangeOp): CheckedChange => {
    if (ch.op === 'create') return { op: 'create', path: toRepo(ch.path), content: decode(ch.content, ch.path) };
    if (ch.op === 'update') {
      return { op: 'update', path: toRepo(ch.path), sha: ch.sha, content: decode(ch.content, ch.path) };
    }
    if (ch.op === 'delete') return { op: 'delete', path: toRepo(ch.path), sha: ch.sha };
    const rename: CheckedChange = {
      op: 'rename',
      fromPath: toRepo(ch.from_path),
      path: toRepo(ch.path),
      sha: ch.sha,
    };
    if (ch.content !== undefined) rename.content = decode(ch.content, ch.path);
    return rename;
  });
  // The repo's ignore list: changes to those paths never reach the working
  // copy, from anyone. A device that knows the list does not send them.
  const ignored = ignoreMatcher(r.repo.ignore);
  const taken = changes.filter((ch) => !ignored(ch.path));
  if (taken.length === 0) return { head: (await repos.fresh(r.repo)).head };
  changes.splice(0, changes.length, ...taken);
  // A file larger than the per-request budget travels alone (design doc: Commit request).
  if (total > LIMITS.maxCommitBytes && changes.length > 1) throw new HttpError(413, 'commit_too_large');
  const touched = changes.flatMap((ch) => (ch.op === 'rename' ? [ch.fromPath, ch.path] : [ch.path]));
  if (new Set(touched).size !== touched.length) throw badRequest('a path appears twice in one commit');

  // Access rules, step 6: no two paths that differ only in case.
  const { files } = await mounts.tree(r);
  const result = new Set(files.map((f) => toRepoPath(r.prefix, f.path)));
  for (const ch of changes) {
    if (ch.op === 'delete') result.delete(ch.path);
    else if (ch.op === 'rename') {
      result.delete(ch.fromPath);
      result.add(ch.path);
    } else result.add(ch.path);
  }
  const collisions = caseCollisions(result);
  if (collisions.length > 0) {
    throw conflict('case_collision', 'paths differ only in letter case', {
      paths: collisions.flat().map((p) => toMountPath(r.prefix, p)),
    });
  }
  // Git has no empty folders: a recipient deleting the last file would make
  // the shared folder disappear for everyone, which reads as a broken share.
  if (r.share && result.size === 0) {
    throw conflict(
      'would_empty_share',
      'the last file of a shared folder cannot be deleted; restore one, or leave the share',
    );
  }

  try {
    const head = await repos.stage(r.repo, changes, userId);
    await mounts.refreshShares(r.repo);
    return { head };
  } catch (e) {
    if (e instanceof ConflictError) {
      throw conflict('conflict', 'files changed on the remote', {
        paths: e.paths.map((p) => toMountPath(r.prefix, p) ?? p),
      });
    }
    throw e;
  }
}
