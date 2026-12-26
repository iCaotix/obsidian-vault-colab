import {
  type DeletedResponse,
  encodeBlobBatch,
  type FileHistoryResponse,
  type HeadsResponse,
  type IgnoredResponse,
  LIMITS,
  mountIgnore,
  type PieceResponse,
  type RestoreResponse,
  type RevertResponse,
  type SavedCommitsResponse,
  type SaveResponse,
  type TreeResponse,
  toMountPath,
  type UnsavedFile,
  type UnsavedResponse,
  type UploadResponse,
} from '@vault-collab/shared';
import { type Context, Hono } from 'hono';
import { applyChanges } from '../domain/changes.ts';
import { deletedFiles, fileHistory, oldBlob, restoreFiles, savedCommits, undoCommit } from '../domain/history.ts';
import { mountName, type ResolvedMount } from '../domain/mounts.ts';
import { ownVault } from '../domain/ownership.ts';
import { badRequest, HttpError, notFound } from '../errors.ts';
import { type BareRepo, fileCount } from '../git/repo.ts';
import { body, commitBodyLimit, type Deps, type Env, optionalBody, param, query } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { receiveStream, STALL_MS, sendStream } from '../http/transfers.ts';
import { Slots } from '../ratelimit.ts';
import { deleteMount, mountsInVault, renameMount } from '../store/mounts.ts';

// Mounts and their sync (docs/design/sync.md and working-copy.md). Each route
// first finds the mount under the access rules (domain/mounts.ts).

/**
 * The limits on concurrent uploads: for each user, and for all users. An upload
 * uses almost no memory. The limits on downloads are in app.ts.
 */
const UPLOADS = [16, 32] as const;

/** If there is no free slot, the answer is 429. The plugin then waits and tries again. */
export function slot<K>(slots: Slots<K>, key: K): () => void {
  const done = slots.take(key);
  if (!done) throw new HttpError(429, 'rate_limited', 'too many concurrent file transfers', { retry_after: 5 });
  return done;
}

export function mountRoutes(deps: Deps) {
  const r = new Hono<Env>();
  // Only these routes get the larger limit, and only after the session check (app.ts).
  const commitBody = commitBodyLimit();
  const { db, config, repos, mounts, gitignore, uploads, downloads } = deps;
  const uploadSlots = new Slots<number>(...UPLOADS);

  r.patch('/mounts/:id', async (c) => {
    const m = mounts.own(param(c, 'id'), c.get('user').id);
    if (m.kind === 'root') throw badRequest('only share mounts have a name');
    const name = mountName((await body(c, S.NameBody)).name);
    await mounts.checkName(m.vault_id, name, m.name);
    renameMount(db, m.id, name);
    return c.body(null, 204);
  });

  r.delete('/mounts/:id', (c) => {
    const m = mounts.own(param(c, 'id'), c.get('user').id);
    deleteMount(db, m.id);
    return c.body(null, 204);
  });

  r.get('/mounts/:id/tree', async (c) => {
    const r = mounts.resolve(param(c, 'id'), c.get('user').id);
    const tree = await mounts.tree(r);
    const { head, unsaved } = tree;
    const files = await mounts.dated(r, tree);
    // The sync of the owner also finds a missing folder, for example after a push from a different Git client.
    if (!r.share) await mounts.refreshShares(r.repo);
    const ignore = mountIgnore(r.repo.ignore, r.prefix);
    const rules = await gitignore.version(r, tree.repo, head);
    return c.json({ head, files, unsaved, ignore, gitignore: rules } satisfies TreeResponse);
  });

  // docs/design/gitignore.md.
  r.post('/mounts/:id/ignored', commitBody, async (c) => {
    const user = c.get('user');
    const r = mounts.resolve(param(c, 'id'), user.id);
    const { paths } = await body(c, S.IgnoredBody);
    return c.json({ paths: await gitignore.ignored(r, user.id, paths) } satisfies IgnoredResponse);
  });

  r.get('/vaults/:id/heads', async (c) => {
    const user = c.get('user');
    const vault = ownVault(db, param(c, 'id'), user.id);
    const heads: HeadsResponse['mounts'] = [];
    for (const m of mountsInVault(db, vault.id)) {
      let r: ResolvedMount;
      try {
        r = mounts.resolve(m.id, user.id);
      } catch {
        continue; // the mount does not exist: the next sync finds this and removes the files
      }
      try {
        const { repo, head, unsaved } = await repos.fresh(r.repo);
        const inMount = mounts.inMount(r);
        const changes = unsaved.filter((ch) => inMount(ch.path));
        const renames =
          head && changes.length > 1 ? await repos.renames(r.repo.id, repo, head) : new Map<string, string>();
        heads.push({ id: m.id, head, unsaved: fileCount(changes, renames) });
      } catch {
        heads.push({ id: m.id, head: null, unsaved: 0 });
      }
    }
    return c.json({ mounts: heads } satisfies HeadsResponse);
  });

  r.post('/mounts/:id/save', commitBody, async (c) => {
    const user = c.get('user');
    const r = mounts.resolve(param(c, 'id'), user.id);
    mounts.requireWritable(r);
    mounts.requireActiveShare(r);
    const b = await optionalBody(c, S.SaveBody);
    const paths = b.paths && (await mounts.withRenames(r, b.paths));
    const result = await repos.save(r.repo, mounts.inMount(r, paths), user, b.message);
    await mounts.refreshShares(r.repo);
    return c.json(result satisfies SaveResponse);
  });

  r.get('/mounts/:id/unsaved', async (c) => {
    const r = mounts.resolve(param(c, 'id'), c.get('user').id);
    const { repo, head } = await repos.fresh(r.repo);
    const changers = repos.changers(r.repo.id);
    const unsaved = await mounts.unsaved(r);
    const sizes = await repo.blobSizes(unsaved.flatMap((ch) => [ch.oldSha, ch.newSha]).filter((sha) => sha !== null));
    const sizeOf = (sha: string | null) => (sha === null ? null : (sizes.get(sha) ?? null));
    const listed = unsaved.map(
      (ch): UnsavedFile => ({
        path: toMountPath(r.prefix, ch.path)!,
        change: ch.oldSha === null ? 'added' : ch.newSha === null ? 'deleted' : 'changed',
        old_sha: ch.oldSha,
        new_sha: ch.newSha,
        old_size: sizeOf(ch.oldSha),
        new_size: sizeOf(ch.newSha),
        ...(ch.oldSha !== null && ch.oldSha === ch.newSha ? { same_content: true as const } : {}),
        changed_by: changers.get(ch.path) ?? [],
      }),
    );
    // The entry for the new path includes the deletion of the old path.
    const renames = await mounts.renames(r);
    const byPath = new Map(listed.map((f) => [f.path, f]));
    const folded = new Set<string>();
    for (const [to, from] of renames) {
      const [added, deleted] = [byPath.get(to), byPath.get(from)];
      if (added?.change !== 'added' || deleted?.change !== 'deleted') continue;
      const names = new Set<string>();
      const changedBy = [...added.changed_by, ...deleted.changed_by].filter(
        (c) => !names.has(c.username) && names.add(c.username),
      );
      const { old_sha, old_size } = deleted;
      byPath.set(to, { ...added, change: 'renamed', old_path: from, old_sha, old_size, changed_by: changedBy });
      folded.add(from);
    }
    const files = [...byPath.values()]
      .filter((f) => !folded.has(f.path))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return c.json({ head, files } satisfies UnsavedResponse);
  });

  // All the users who can save the files can also revert them.
  r.post('/mounts/:id/revert', commitBody, async (c) => {
    const r = mounts.resolve(param(c, 'id'), c.get('user').id);
    mounts.requireWritable(r);
    mounts.requireActiveShare(r);
    const b = await body(c, S.RevertBody);
    const result = await repos.revert(r.repo, mounts.inMount(r, await mounts.withRenames(r, b.paths)));
    await mounts.refreshShares(r.repo);
    return c.json(result satisfies RevertResponse);
  });

  // docs/design/history.md. Only for the owners of the repo.
  r.get('/mounts/:id/history', async (c) => {
    const r = mounts.resolve(param(c, 'id'), c.get('user').id);
    const { path } = query(c, S.HistoryPath);
    return c.json((await fileHistory({ repos, mounts }, r, path)) satisfies FileHistoryResponse);
  });

  r.get('/mounts/:id/deleted', async (c) => {
    const r = mounts.resolve(param(c, 'id'), c.get('user').id);
    return c.json((await deletedFiles({ repos, mounts }, r)) satisfies DeletedResponse);
  });

  r.get('/mounts/:id/commits', async (c) => {
    const r = mounts.resolve(param(c, 'id'), c.get('user').id);
    return c.json((await savedCommits({ repos, mounts }, r)) satisfies SavedCommitsResponse);
  });

  r.get('/mounts/:id/history/:commit/file', async (c) => {
    const r = mounts.resolve(param(c, 'id'), c.get('user').id);
    const commit = c.req.param('commit');
    if (!S.COMMIT_SHA.test(commit)) throw notFound();
    const { repo, sha } = await oldBlob({ repos, mounts }, r, commit, query(c, S.HistoryPath).path);
    return sendBlob(c, repo, sha);
  });

  r.post('/mounts/:id/restore', commitBody, async (c) => {
    const user = c.get('user');
    const r = mounts.resolve(param(c, 'id'), user.id);
    const { files } = await body(c, S.RestoreBody);
    return c.json((await restoreFiles({ repos, mounts }, r, files, user.id)) satisfies RestoreResponse);
  });

  r.post('/mounts/:id/undo', commitBody, async (c) => {
    const user = c.get('user');
    const r = mounts.resolve(param(c, 'id'), user.id);
    const { commit } = await body(c, S.UndoBody);
    return c.json((await undoCommit({ repos, mounts }, r, commit, user.id)) satisfies RestoreResponse);
  });

  r.get('/mounts/:id/blob/:sha', async (c) => {
    const user = c.get('user');
    const r = mounts.resolve(param(c, 'id'), user.id);
    const sha = c.req.param('sha');
    if (!S.BLOB_SHA.test(sha)) throw notFound();
    const { repo, shas } = await mounts.readable(r, [sha]);
    // Also permits the version on the branch of an unsaved file, for its diff.
    if (!shas.has(sha) && !(await mounts.unsaved(r)).some((ch) => ch.oldSha === sha)) {
      throw notFound('blob_not_in_mount');
    }
    return sendBlob(c, repo, sha);
  });

  /** The caller examined the access to the blob. */
  async function sendBlob(c: Context<Env>, repo: BareRepo, sha: string) {
    const part = c.req.query('offset') === undefined ? undefined : query(c, S.BlobPart);
    const { size, stream } = await repo.streamBlob(sha, part);
    if (part && part.offset >= size) throw badRequest(`the size of the file is ${size} bytes`);
    const bytes = part ? Math.min(part.length, size - part.offset) : size;
    const headers = { 'content-type': 'application/octet-stream', 'content-length': String(bytes) };
    // Hono uses this route for HEAD and discards the body.
    if (c.req.method === 'HEAD') return c.body(null, 200, headers);
    stream.once('close', slot(downloads, `user:${c.get('user').id}`));
    return c.body(sendStream(stream, config.stallMs ?? STALL_MS), 200, headers);
  }

  // docs/design/api.md, Many files in one request. Only files up to the inline
  // limit, in the sequence of the request, up to maxBatchBytes. The answer does
  // not contain the other files. The device gets them one by one.
  r.get('/mounts/:id/blobs', async (c) => {
    const user = c.get('user');
    const r = mounts.resolve(param(c, 'id'), user.id);
    const wanted = [...new Set(query(c, S.BlobBatch).shas)];
    const { repo, shas } = await mounts.readable(r, wanted);
    const done = slot(downloads, `user:${user.id}`);
    try {
      const sizes = await repo.blobSizes(wanted.filter((sha) => shas.has(sha)));
      const picked: string[] = [];
      let total = 0;
      for (const sha of wanted) {
        const size = sizes.get(sha);
        if (size === undefined || size > LIMITS.maxInlineBytes) continue;
        if (total + size > LIMITS.maxBatchBytes) break;
        picked.push(sha);
        total += size;
      }
      const blobs = await repo.readBlobs(picked);
      const files = picked.flatMap((sha) => {
        const bytes = blobs.get(sha);
        return bytes ? [{ sha, bytes }] : [];
      });
      return c.body(encodeBlobBatch(files), 200, { 'content-type': 'application/octet-stream' });
    } finally {
      done();
    }
  });

  // docs/design/large-files.md.
  r.post('/mounts/:id/blobs/:sha', async (c) => {
    const user = c.get('user');
    const resolved = mounts.resolve(param(c, 'id'), user.id);
    mounts.requireWritable(resolved);
    const sha = c.req.param('sha');
    if (!S.BLOB_SHA.test(sha)) throw badRequest('the sha is not a Git blob sha');
    const { size, offset } = query(c, S.UploadPiece);
    const raw = c.req.raw.body;
    const piece = { sha, size, offset, body: raw && receiveStream(raw, config.stallMs ?? STALL_MS) };
    const done = slot(uploadSlots, user.id);
    try {
      const result = await uploads.receivePiece(resolved.repo, user.id, piece, config.maxFileBytes);
      return c.json(result satisfies PieceResponse | UploadResponse, 'sha' in result ? 201 : 200);
    } finally {
      done();
    }
  });

  // docs/design/working-copy.md, Syncing against it.
  r.post('/mounts/:id/changes', commitBody, async (c) => {
    const user = c.get('user');
    const resolved = mounts.resolve(param(c, 'id'), user.id);
    mounts.requireWritable(resolved);
    const b = await body(c, S.CommitBody);
    return c.json(await applyChanges({ repos, mounts, uploads, config }, resolved, b.changes, user.id));
  });

  return r;
}
