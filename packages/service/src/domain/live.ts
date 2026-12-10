import { gitBlobSha, type ShareMode, toMountPath } from '@vault-colab/shared';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { HttpError, notFound } from '../errors.ts';
import { mib } from '../http/context.ts';
import type { LiveBackend, LiveGrant } from '../live.ts';
import type { RepoManager } from '../repos.ts';
import { userById } from '../store/users.ts';
import type { Mounts, ResolvedMount } from './mounts.ts';

// Live documents and Git (design doc: Live co-editing): who may open a live
// document now, and how its text comes from the working copy and goes back.

/**
 * Access over the WebSocket, step 2: the document must have been issued to
 * this user, through a mount that still reaches the file under the access
 * rules now. Read-write wins when several mounts reach it.
 */
function liveAccess(db: Db, mounts: Mounts, userId: number, documentId: string): LiveGrant | null {
  const doc = db.get<{ repo_id: number; path: string }>(
    'SELECT repo_id, path FROM live_documents WHERE id = ?',
    documentId,
  );
  if (!doc) return null;
  const grants = db.all<{ mount_id: number }>(
    'SELECT mount_id FROM live_grants WHERE user_id = ? AND document_id = ?',
    userId,
    documentId,
  );
  let mode: ShareMode | null = null;
  for (const { mount_id } of grants) {
    let r: ResolvedMount;
    try {
      r = mounts.resolve(mount_id, userId);
    } catch {
      continue;
    }
    if (r.repo.id !== doc.repo_id) continue;
    const mountPath = toMountPath(r.prefix, doc.path);
    if (mountPath === null || mounts.livePath(r, mountPath) !== doc.path) continue;
    if (r.mode === 'rw') return { repoId: doc.repo_id, path: doc.path, mode: 'rw' };
    mode = r.mode;
  }
  return mode ? { repoId: doc.repo_id, path: doc.path, mode } : null;
}

/**
 * Live co-editing's way into Git (live.ts): the access check above, reading
 * a file, committing one. `accessListeners` are told when a request may
 * have taken access away (app.ts), and the live server checks its
 * connections again.
 */
export function liveBackend(
  { db, repos, mounts, config }: { db: Db; repos: RepoManager; mounts: Mounts; config: Config },
  accessListeners: Set<() => void>,
): LiveBackend {
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  return {
    access: (userId, documentId) => liveAccess(db, mounts, userId, documentId),

    onHeadChange: (listener) => repos.onHeadChange(listener),

    onAccessChange: (listener) => void accessListeners.add(listener),

    locate(documentId) {
      const doc = db.get<{ repo_id: number; path: string }>(
        'SELECT repo_id, path FROM live_documents WHERE id = ?',
        documentId,
      );
      return doc ? { repoId: doc.repo_id, path: doc.path } : null;
    },

    username: (userId) => userById(db, userId)?.username ?? null,

    async refresh(repoId) {
      const row = repos.row(repoId);
      if (row) await repos.fresh(row);
    },

    async load(repoId, path) {
      const row = repos.row(repoId);
      if (!row) throw notFound();
      const { repo, head } = await repos.fresh(row);
      const entry = head ? (await repo.entriesAt(head, [path])).get(path) : undefined;
      if (!entry) return { text: '', sha: null };
      // A note that is not UTF-8 is not live; its connection fails to load.
      return { text: utf8.decode(await repo.readBlob(entry.sha)), sha: entry.sha };
    },

    async commit(repoId, path, base, text, typed) {
      const row = repos.row(repoId);
      if (!row) throw notFound();
      const content = new TextEncoder().encode(text);
      if (content.byteLength > config.maxFileBytes) {
        throw new HttpError(413, 'file_too_large', `${path} is larger than ${mib(config.maxFileBytes)}`);
      }
      // Into the working copy; the save that commits it names whoever typed most.
      await repos.stage(
        row,
        [base ? { op: 'update', path, sha: base, content } : { op: 'create', path, content }],
        typed,
        // A note new to the repo goes out at once: the others' devices lack the file, not just its latest text.
        { live: base !== null },
      );
      await mounts.refreshShares(row);
      return gitBlobSha(content);
    },
  };
}
