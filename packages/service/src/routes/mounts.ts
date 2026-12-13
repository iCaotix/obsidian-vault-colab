import {
  type HeadsResponse,
  mountIgnore,
  type PieceResponse,
  type RevertResponse,
  type SaveResponse,
  type TreeResponse,
  toMountPath,
  type UnsavedFile,
  type UnsavedResponse,
  type UploadResponse,
} from '@vault-colab/shared';
import { Hono } from 'hono';
import { applyChanges } from '../domain/changes.ts';
import { mountName, type ResolvedMount } from '../domain/mounts.ts';
import { ownVault } from '../domain/ownership.ts';
import { badRequest, HttpError, notFound } from '../errors.ts';
import { body, commitBodyLimit, type Deps, type Env, optionalBody, param, query } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { receiveStream, STALL_MS, sendStream } from '../http/transfers.ts';
import { Slots } from '../ratelimit.ts';
import { deleteMount, mountsInVault, renameMount } from '../store/mounts.ts';

// Mounts and their sync (design doc: Sync algorithm, Working copy and Save).
// These routes rename and remove the mounts of a vault, and read the tree and
// the blobs of a mount. They also give the heads for automatic sync, accept the
// changes of a device, save and revert. Each route first finds the mount under
// the access rules (domain/mounts.ts).

/**
 * The limit on concurrent file transfers, for each user and for all users. A
 * device sends and gets one file at a time. A download that waits for its
 * device uses approximately 4 MiB of the 256 MiB of the container, with the
 * memory of git. An upload uses almost no memory.
 */
const DOWNLOADS = [6, 12] as const;
const UPLOADS = [16, 32] as const;

/**
 * A slot for the file of a user, and the function that releases it. If there is
 * no free slot, the answer is 429. The plugin then waits and tries again.
 */
function slot(slots: Slots<number>, userId: number): () => void {
  const done = slots.take(userId);
  if (!done) throw new HttpError(429, 'rate_limited', 'too many concurrent file transfers', { retry_after: 5 });
  return done;
}

export function mountRoutes(deps: Deps) {
  const r = new Hono<Env>();
  // Only a commit gets the larger limit, and only after the session check (app.ts).
  const commitBody = commitBodyLimit();
  const { db, config, repos, mounts, uploads } = deps;
  const downloadSlots = new Slots<number>(...DOWNLOADS);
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
    const { head, files, unsaved } = await mounts.tree(r);
    // The sync of the owner also finds this, for example after a push from a different Git client.
    if (!r.share) await mounts.refreshShares(r.repo);
    const ignore = mountIgnore(r.repo.ignore, r.prefix);
    return c.json({ head, files, unsaved, ignore } satisfies TreeResponse);
  });

  // The data that automatic sync examines between syncs: the working copy of
  // each mount and its number of unsaved files.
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
        const { head, unsaved } = await repos.fresh(r.repo);
        const inMount = mounts.inMount(r);
        heads.push({ id: m.id, head, unsaved: unsaved.filter((ch) => inMount(ch.path)).length });
      } catch {
        heads.push({ id: m.id, head: null, unsaved: 0 });
      }
    }
    return c.json({ mounts: heads } satisfies HeadsResponse);
  });

  // Design doc: Save. Commits the unsaved changes of the mount to the branch, as one commit.
  r.post('/mounts/:id/save', async (c) => {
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

  // The changes that a save of the mount commits, and the users who changed each file.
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
        changed_by: changers.get(ch.path) ?? [],
      }),
    );
    // A rename is one entry. The entry for the new path includes the deletion of the old path.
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

  // Reverts unsaved files to the version on the branch, for all devices. All
  // the users who can save the files can also revert them.
  r.post('/mounts/:id/revert', async (c) => {
    const r = mounts.resolve(param(c, 'id'), c.get('user').id);
    mounts.requireWritable(r);
    mounts.requireActiveShare(r);
    const b = await body(c, S.RevertBody);
    const result = await repos.revert(r.repo, mounts.inMount(r, await mounts.withRenames(r, b.paths)));
    await mounts.refreshShares(r.repo);
    return c.json(result satisfies RevertResponse);
  });

  r.get('/mounts/:id/blob/:sha', async (c) => {
    const user = c.get('user');
    const r = mounts.resolve(param(c, 'id'), user.id);
    const sha = c.req.param('sha');
    if (!S.BLOB_SHA.test(sha)) throw notFound();
    const { repo, shas } = await mounts.shas(r);
    // Also permits the version on the branch of an unsaved file, for its diff.
    if (!shas.has(sha) && !(await mounts.unsaved(r)).some((ch) => ch.oldSha === sha)) {
      throw notFound('blob_not_in_mount');
    }
    // The content streams from git. Thus a large file is never fully in memory.
    const part = c.req.query('offset') === undefined ? undefined : query(c, S.BlobPart);
    const { size, stream } = await repo.streamBlob(sha, part);
    if (part && part.offset >= size) throw badRequest(`the size of the file is ${size} bytes`);
    const bytes = part ? Math.min(part.length, size - part.offset) : size;
    const headers = { 'content-type': 'application/octet-stream', 'content-length': String(bytes) };
    // Hono uses this route for HEAD and discards the body.
    if (c.req.method === 'HEAD') return c.body(null, 200, headers);
    stream.once('close', slot(downloadSlots, user.id));
    return c.body(sendStream(stream, config.stallMs ?? STALL_MS), 200, headers);
  });

  // Uploads a file that is too large for an inline change into the clone of the
  // repo, as raw bytes and in pieces. The sha of the full file identifies it,
  // and a change then uses this sha (design doc: Commit request).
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

  // The changes of a device go into the working copy (design doc: Syncing against it).
  r.post('/mounts/:id/changes', commitBody, async (c) => {
    const user = c.get('user');
    const resolved = mounts.resolve(param(c, 'id'), user.id);
    mounts.requireWritable(resolved);
    const b = await body(c, S.CommitBody);
    return c.json(await applyChanges({ repos, mounts, uploads, config }, resolved, b.changes, user.id));
  });

  return r;
}
