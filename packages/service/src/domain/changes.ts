import { type ChangeOp, caseCollisions, ignoreMatcher, LIMITS, toMountPath, toRepoPath } from '@vault-collab/shared';
import type { Config } from '../config.ts';
import { badRequest, conflict, HttpError } from '../errors.ts';
import { type CheckedChange, ConflictError } from '../git/commit.ts';
import type { Content } from '../git/repo.ts';
import { mib } from '../http/context.ts';
import type { RepoManager } from '../repos.ts';
import type { Uploads } from '../uploads.ts';
import type { Mounts, ResolvedMount } from './mounts.ts';

// docs/design/working-copy.md, Syncing against it.

/**
 * Applies the changes of a device to a mount with write access, and returns its
 * new head. If the service rejects one change, it rejects all of them. It
 * discards changes to paths on the ignore list of the repo.
 */
export async function applyChanges(
  { repos, mounts, uploads, config }: { repos: RepoManager; mounts: Mounts; uploads: Uploads; config: Config },
  r: ResolvedMount,
  ops: ChangeOp[],
  userId: number,
): Promise<{ head: string | null }> {
  let total = 0;
  const notUploaded: string[] = [];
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
  const dated = (ch: { mtime?: number }) => (ch.mtime === undefined ? {} : { mtime: ch.mtime });
  const changes: CheckedChange[] = ops.map((ch: ChangeOp): CheckedChange => {
    if (ch.op === 'create')
      return { op: 'create', path: toRepo(ch.path), content: required(ch, ch.path), ...dated(ch) };
    if (ch.op === 'update') {
      return { op: 'update', path: toRepo(ch.path), sha: ch.sha, content: required(ch, ch.path), ...dated(ch) };
    }
    if (ch.op === 'delete') return { op: 'delete', path: toRepo(ch.path), sha: ch.sha };
    const rename: CheckedChange = {
      op: 'rename',
      fromPath: toRepo(ch.from_path),
      path: toRepo(ch.path),
      sha: ch.sha,
      ...dated(ch),
    };
    const content = contentOf(ch, ch.path);
    if (content) rename.content = content;
    return rename;
  });
  // Uploads stay for a limited time. After that, or after a restart, the device
  // sends the file again.
  if (notUploaded.length > 0) {
    throw conflict('upload_missing', 'upload these files again', { paths: notUploaded });
  }
  // Changes to ignored paths never go into the working copy, for all users. A
  // device that has the list does not send them.
  const ignored = ignoreMatcher(r.repo.ignore);
  const taken = changes.filter((ch) => !ignored(ch.path));
  if (taken.length === 0) return { head: (await repos.fresh(r.repo)).head };
  changes.splice(0, changes.length, ...taken);
  // If a file is too large for an inline change, the device uploads it first.
  if (total > LIMITS.maxCommitBytes) throw new HttpError(413, 'commit_too_large');
  const touched = changes.flatMap((ch) => (ch.op === 'rename' ? [ch.fromPath, ch.path] : [ch.path]));
  if (new Set(touched).size !== touched.length) throw badRequest('a path is in the commit two times');

  // Access rules, step 6: a change must not make or edit a path when the letter
  // case is the only difference to a different path. If a different Git client
  // pushed such names, the changes to other files are still possible.
  const { files } = await mounts.tree(r);
  const result = new Set<string>();
  // Git can have two forms of one name in Unicode, for example NFC and NFD. The
  // tree then contains the path two times.
  const twice = new Set<string>();
  for (const f of files) {
    const path = toRepoPath(r.prefix, f.path);
    if (result.has(path)) twice.add(path);
    result.add(path);
  }
  const ambiguous = touched.filter((p) => twice.has(p));
  for (const ch of changes) {
    if (ch.op === 'delete') result.delete(ch.path);
    else if (ch.op === 'rename') {
      result.delete(ch.fromPath);
      result.add(ch.path);
    } else result.add(ch.path);
  }
  const written = new Set(changes.flatMap((ch) => (ch.op === 'delete' ? [] : [ch.path])));
  const collisions = [ambiguous, ...caseCollisions(result).filter((group) => group.some((p) => written.has(p)))].flat();
  if (collisions.length > 0) {
    throw conflict('case_collision', 'only the letter case of these paths is different', {
      paths: collisions.map((p) => toMountPath(r.prefix, p)),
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
