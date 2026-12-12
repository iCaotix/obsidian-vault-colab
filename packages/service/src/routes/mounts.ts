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

// Mounts and their sync (design doc: Sync algorithm, Working copy and Save):
// renaming and removing a vault's mounts, a mount's tree and blobs, the
// heads automatic sync checks, a device's changes, saving and reverting.
// Every route resolves the mount under the access rules first (domain/mounts.ts).

/**
 * Files on their way at once, per user and in all. A device sends and fetches
 * one at a time. A download that waits for its device holds about 4 MiB of the
 * container's 256, git's share included; an upload next to nothing.
 */
const DOWNLOADS = [6, 12] as const;
const UPLOADS = [16, 32] as const;

/** A slot for a user's file, and how to give it back; without a free one 429, which the plugin waits out. */
function slot(slots: Slots<number>, userId: number): () => void {
  const done = slots.take(userId);
  if (!done) throw new HttpError(429, 'rate_limited', 'too many files on their way at once', { retry_after: 5 });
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
    // The owner's sync notices too, e.g. after a push from another Git client.
    if (!r.share) await mounts.refreshShares(r.repo);
    const ignore = mountIgnore(r.repo.ignore, r.prefix);
    return c.json({ head, files, unsaved, ignore } satisfies TreeResponse);
  });

  // What automatic sync checks between syncs: each mount's working copy and its unsaved count.
  r.get('/vaults/:id/heads', async (c) => {
    const user = c.get('user');
    const vault = ownVault(db, param(c, 'id'), user.id);
    const heads: HeadsResponse['mounts'] = [];
    for (const m of mountsInVault(db, vault.id)) {
      let r: ResolvedMount;
      try {
        r = mounts.resolve(m.id, user.id);
      } catch {
        continue; // gone: the next sync of the mount finds out and cleans up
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

  // Design doc: Save. The mount's unsaved changes, as one commit on the branch.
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

  // What a save of the mount would commit, and who changed each file.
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
    // A rename is one entry: the delete of the old path folds into the add of the new one.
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

  // Put unsaved files back as they are on the branch, for every device. Whoever may save them may.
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
    // Also the branch's version of an unsaved file, for its diff.
    if (!shas.has(sha) && !(await mounts.unsaved(r)).some((ch) => ch.oldSha === sha)) {
      throw notFound('blob_not_in_mount');
    }
    // Streamed from git as it reads it: a large file never sits in memory whole.
    const part = c.req.query('offset') === undefined ? undefined : query(c, S.BlobPart);
    const { size, stream } = await repo.streamBlob(sha, part);
    if (part && part.offset >= size) throw badRequest(`the file has ${size} bytes`);
    const bytes = part ? Math.min(part.length, size - part.offset) : size;
    const headers = { 'content-type': 'application/octet-stream', 'content-length': String(bytes) };
    // Hono answers HEAD with this route and drops the body.
    if (c.req.method === 'HEAD') return c.body(null, 200, headers);
    stream.once('close', slot(downloadSlots, user.id));
    return c.body(sendStream(stream, config.stallMs ?? STALL_MS), 200, headers);
  });

  // A file larger than an inline change takes, raw and in pieces, into the
  // repo's clone under the sha the whole will have; a change then names it by
  // that (design doc: Commit request).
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

  // A device's changes go into the working copy (design doc: Syncing against it).
  r.post('/mounts/:id/changes', commitBody, async (c) => {
    const user = c.get('user');
    const resolved = mounts.resolve(param(c, 'id'), user.id);
    mounts.requireWritable(resolved);
    const b = await body(c, S.CommitBody);
    return c.json(await applyChanges({ repos, mounts, uploads, config }, resolved, b.changes, user.id));
  });

  return r;
}
