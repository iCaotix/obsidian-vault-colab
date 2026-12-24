import { ignoreMatcher, isMarkdown, type LiveResponse, normalizeRelPath } from '@vault-collab/shared';
import { Hono } from 'hono';
import { badRequest, conflict } from '../errors.ts';
import { body, type Deps, type Env, param } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { liveDocumentId } from '../security.ts';
import { issueLiveDocument } from '../store/live.ts';

export function liveRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, config, mounts, gitignore } = deps;

  r.post('/mounts/:id/live', async (c) => {
    const user = c.get('user');
    const mountId = param(c, 'id');
    const r = mounts.resolve(mountId, user.id);
    const b = await body(c, S.LiveBody);
    const mountPath = normalizeRelPath(b.path);
    mounts.requireActiveShare(r);
    if (!isMarkdown(mountPath)) throw badRequest('only Markdown notes can be live');
    const path = mounts.livePath(r, mountPath);
    if (path === null) throw badRequest(`${mountPath} is in a share mount`);
    if (ignoreMatcher(r.repo.ignore)(path)) throw conflict('ignored', `${mountPath} is on the ignore list of the repo`);
    // A live document makes the file in the repo.
    if ((await gitignore.ignored(r, user.id, [mountPath])).length > 0) {
      throw conflict('ignored', `a .gitignore of the repo ignores ${mountPath}`);
    }
    const id = liveDocumentId(config.masterKey, r.repo.id, path);
    issueLiveDocument(db, { id, repoId: r.repo.id, path }, user.id, mountId);
    return c.json({ id, mode: r.mode } satisfies LiveResponse);
  });

  return r;
}
