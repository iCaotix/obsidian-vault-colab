import { Hono } from 'hono';
import {
  addRemoteShare,
  addShare,
  changeShareMode,
  endShare,
  leaveRemoteShare,
  offerShare,
  openOffer,
  ownersShare,
  shareOfferedTo,
} from '../domain/shares.ts';
import { body, type Deps, type Env, param } from '../http/context.ts';
import * as S from '../http/schemas.ts';

// Shares (design doc: Sharing a folder): offered by a repo's owners, changed
// and stopped by them, added to a vault or left by the recipient; and shares
// from users of peers, added and left the same way. The rules are in
// domain/shares.ts.

export function shareRoutes(deps: Deps) {
  const r = new Hono<Env>();

  r.post('/shares', async (c) => {
    const b = await body(c, S.ShareBody);
    return c.json(await offerShare(deps, c.get('user'), b), 201);
  });

  r.patch('/shares/:id', async (c) => {
    const share = ownersShare(deps, param(c, 'id'), c.get('user').id);
    const { mode } = await body(c, S.PatchShareBody);
    await changeShareMode(deps, c.get('user'), share, mode);
    return c.body(null, 204);
  });

  r.delete('/shares/:id', async (c) => {
    await endShare(deps, c.get('user'), param(c, 'id'));
    return c.body(null, 204);
  });

  r.post('/shares/:id/mounts', async (c) => {
    const share = shareOfferedTo(deps, param(c, 'id'), c.get('user').id);
    const b = await body(c, S.MountBody);
    return c.json(await addShare(deps, c.get('user'), share, b), 201);
  });

  // --- shares from peers (federation) ----------------------------------------------

  r.post('/offers/:id/mounts', async (c) => {
    const offer = openOffer(deps, param(c, 'id'), c.get('user').id);
    const b = await body(c, S.MountBody);
    return c.json(await addRemoteShare(deps, c.get('user'), offer, b), 201);
  });

  r.delete('/offers/:id', async (c) => {
    return c.json({ owner_told: await leaveRemoteShare(deps, c.get('user'), param(c, 'id')) });
  });

  return r;
}
