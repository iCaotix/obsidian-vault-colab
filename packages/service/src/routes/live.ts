import { ignoreMatcher, type LiveResponse, normalizeRelPath } from '@vault-colab/shared';
import { Hono } from 'hono';
import { isMarkdown } from '../domain/mounts.ts';
import { badRequest, conflict } from '../errors.ts';
import { body, type Deps, type Env, param } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { liveDocumentId } from '../security.ts';
import { issueLiveDocument } from '../store/live.ts';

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
    issueLiveDocument(db, { id, repoId: r.repo.id, path }, user.id, mountId);
    return c.json({ id, mode: r.mode } satisfies LiveResponse);
  });

  return r;
}
