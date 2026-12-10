import { ignoreMatcher, type LiveResponse, normalizeRelPath } from '@vault-colab/shared';
import { Hono } from 'hono';
import { now } from '../db.ts';
import { isMarkdown } from '../domain/mounts.ts';
import { badRequest, conflict } from '../errors.ts';
import { body, type Deps, type Env, param } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { liveDocumentId } from '../security.ts';

// Live co-editing (design doc: Live co-editing): the id of a note's live
// document, issued to a user through a mount that reaches the note.

export function liveRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, config, mounts } = deps;

  r.post('/mounts/:id/live', async (c) => {
    const user = c.get('user');
    const mountId = param(c, 'id');
    const r = mounts.resolve(mountId, user.id);
    const b = await body(c, S.LiveBody);
    const mountPath = normalizeRelPath(b.path);
    mounts.requireActiveShare(r);
    if (!isMarkdown(mountPath)) throw badRequest('only Markdown notes are live');
    const path = mounts.livePath(r, mountPath);
    if (path === null) throw badRequest(`${mountPath} belongs to a share mount`);
    if (ignoreMatcher(r.repo.ignore)(path)) throw conflict('ignored', `${mountPath} is on the repo's ignore list`);
    const id = liveDocumentId(config.masterKey, r.repo.id, path);
    db.tx(() => {
      db.run('INSERT OR IGNORE INTO live_documents (id, repo_id, path) VALUES (?, ?, ?)', id, r.repo.id, path);
      db.run(
        'INSERT OR REPLACE INTO live_grants (user_id, document_id, mount_id, issued_at) VALUES (?, ?, ?, ?)',
        user.id,
        id,
        mountId,
        now(),
      );
    });
    return c.json({ id, mode: r.mode } satisfies LiveResponse);
  });

  return r;
}
