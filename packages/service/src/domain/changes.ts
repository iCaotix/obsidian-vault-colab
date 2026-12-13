import { type ChangeOp, caseCollisions, ignoreMatcher, LIMITS, toMountPath, toRepoPath } from '@vault-colab/shared';
import type { Config } from '../config.ts';
import { badRequest, conflict, HttpError } from '../errors.ts';
import { type CheckedChange, ConflictError } from '../git/commit.ts';
import type { Content } from '../git/repo.ts';
import { mib } from '../http/context.ts';
import type { RepoManager } from '../repos.ts';
import type { Uploads } from '../uploads.ts';
import type { Mounts, ResolvedMount } from './mounts.ts';

// Applies the changes of a device to the working copy (design doc: Syncing
// against the working copy, Commit request). The code decodes the changes,
// finds their repo paths with the access rules, examines them, and stages them.

/**
 * Applies the changes of a device to a mount with write access, and returns its
 * new head. The service rejects all the changes together in these conditions:
 *
 * - A file is too large.
 * - A change uses an upload that this user did not make (409 upload_missing).
 * - A path is there two times.
 * - Only the letter case of two paths is different (Access rules, step 6).
 * - A shared folder loses its last file.
 * - A file changed at the same time (409 conflict, with the mount paths).
 *
 * The service discards changes to paths on the ignore list of the repo.
 */
export async function applyChanges(
  { repos, mounts, uploads, config }: { repos: RepoManager; mounts: Mounts; uploads: Uploads; config: Config },
  r: ResolvedMount,
  ops: ChangeOp[],
  userId: number,
): Promise<{ head: string | null }> {
  let total = 0;
  const notUploaded: string[] = [];
  /** The new content of a change: inline base64, or a blob that this user uploaded (uploads.ts). */
  const contentOf = (ch: { content?: string; blob?: string }, path: string): Content | undefined => {
    if (ch.content !== undefined && ch.blob !== undefined)
      throw badRequest(`${path}: give content or blob, not the two fields together`);
    if (ch.blob !== undefined) {
      const stored = uploads.uploaded(userId, r.repo.id, ch.blob);
      if (!stored) notUploaded.push(path);
      return stored ?? { sha: ch.blob, size: 0 };
    }
    if (ch.content === undefined) return undefined;
    const buf = Buffer.from(ch.content, 'base64');
    if (buf.length > config.maxFileBytes) {
      throw new HttpError(413, 'file_too_large', `${path} is larger than ${mib(config.maxFileBytes)}`);
    }
    total += buf.length;
    return new Uint8Array(buf);
  };
  const required = (ch: { content?: string; blob?: string }, path: string): Content => {
    const content = contentOf(ch, path);
    if (!content) throw badRequest(`${path}: content or blob is missing`);
    return content;
  };
  const toRepo = (mountPath: string) => mounts.toRepo(r, mountPath);
  const changes: CheckedChange[] = ops.map((ch: ChangeOp): CheckedChange => {
    if (ch.op === 'create') return { op: 'create', path: toRepo(ch.path), content: required(ch, ch.path) };
    if (ch.op === 'update') {
      return { op: 'update', path: toRepo(ch.path), sha: ch.sha, content: required(ch, ch.path) };
    }
    if (ch.op === 'delete') return { op: 'delete', path: toRepo(ch.path), sha: ch.sha };
    const rename: CheckedChange = {
      op: 'rename',
      fromPath: toRepo(ch.from_path),
      path: toRepo(ch.path),
      sha: ch.sha,
    };
    const content = contentOf(ch, ch.path);
    if (content) rename.content = content;
    return rename;
  });
  // Uploads stay in memory for one hour. After that, or after a restart, the
  // device sends the file again, as after all other conflicts.
  if (notUploaded.length > 0) {
    throw conflict('upload_missing', 'upload these files again', { paths: notUploaded });
  }
  // The ignore list of the repo. Changes to these paths never go into the
  // working copy, for all users. A device that has the list does not send them.
  const ignored = ignoreMatcher(r.repo.ignore);
  const taken = changes.filter((ch) => !ignored(ch.path));
  if (taken.length === 0) return { head: (await repos.fresh(r.repo)).head };
  changes.splice(0, changes.length, ...taken);
  // If a file is too large for an inline change, the device uploads it first (design doc: Commit request).
  if (total > LIMITS.maxCommitBytes) throw new HttpError(413, 'commit_too_large');
  const touched = changes.flatMap((ch) => (ch.op === 'rename' ? [ch.fromPath, ch.path] : [ch.path]));
  if (new Set(touched).size !== touched.length) throw badRequest('a path is in the commit two times');

  // Access rules, step 6: two paths must not be different only in letter case.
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
    throw conflict('case_collision', 'only the letter case of these paths is different', {
      paths: collisions.flat().map((p) => toMountPath(r.prefix, p)),
    });
  }
  // Git has no empty folders. If a recipient deletes the last file, the shared
  // folder goes away for all the users, and looks like a broken share.
  if (r.share && result.size === 0) {
    throw conflict(
      'would_empty_share',
      'you cannot delete the last file of a shared folder. Restore one file, or leave the share',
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
