import { Hono } from 'hono';
import {
  changeAccount,
  createAccount,
  createInvite,
  deleteAccount,
  disableAccount,
  enableAccount,
  localAccount,
  newSetupLink,
  revokeInvite,
  revokeSetupLink,
} from '../domain/accounts.ts';
import { adminOnly, body, type Deps, type Env, optionalBody, param, userInfo } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { inviteList } from '../store/invites.ts';
import { setupCodeList } from '../store/setup-codes.ts';
import { userList } from '../store/users.ts';

// docs/design/accounts.md, Admin page. app.ts makes sure that the user is an
// admin. The rules are in domain/accounts.ts.

export function adminAccountRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db } = deps;

  r.post('/invites', adminOnly, async (c) => {
    const { label } = await optionalBody(c, S.InviteBody);
    return c.json(createInvite(deps, c.get('user'), label || null), 201);
  });

  r.delete('/invites/:id', adminOnly, (c) => {
    revokeInvite(deps, c.get('user'), param(c, 'id'));
    return c.body(null, 204);
  });

  r.get('/admin/invites', (c) => c.json(inviteList(db)));

  r.get('/admin/users', (c) => c.json(userList(db)));

  r.post('/admin/users', async (c) => {
    const b = await body(c, S.CreateUserBody);
    return c.json(createAccount(deps, c.get('user'), b), 201);
  });

  r.patch('/admin/users/:id', async (c) => {
    const target = localAccount(db, param(c, 'id'));
    const b = await body(c, S.PatchUserBody);
    return c.json(userInfo(changeAccount(deps, c.get('user'), target, b)));
  });

  r.delete('/admin/users/:id', (c) => {
    deleteAccount(deps, c.get('user'), localAccount(db, param(c, 'id')));
    return c.body(null, 204);
  });

  r.post('/admin/users/:id/disable', async (c) => {
    await disableAccount(deps, c.get('user'), param(c, 'id'));
    return c.body(null, 204);
  });

  r.post('/admin/users/:id/enable', (c) => {
    enableAccount(deps, c.get('user'), param(c, 'id'));
    return c.body(null, 204);
  });

  r.post('/admin/users/:id/setup-links', async (c) => {
    const target = localAccount(db, param(c, 'id'));
    const b = await optionalBody(c, S.SetupLinkBody);
    return c.json(await newSetupLink(deps, c.get('user'), target, b), 201);
  });

  r.get('/admin/setup-links', (c) => c.json(setupCodeList(db)));

  r.delete('/admin/setup-links/:id', (c) => {
    revokeSetupLink(deps, c.get('user'), param(c, 'id'));
    return c.body(null, 204);
  });

  return r;
}
