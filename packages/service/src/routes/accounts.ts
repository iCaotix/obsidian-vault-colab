import {
  type FederationUser,
  LIMITS,
  type MeResponse,
  type OfferedShareInfo,
  type OwnedShareInfo,
  type SessionInfo,
  type SetupResponse,
  type UsersResponse,
  type VaultInfo,
} from '@vault-collab/shared';
import { Hono } from 'hono';
import { snapshotLimits } from '../config.ts';
import { changeOwnAccount, endSession, logIn, logInWithSetupLink, ownSetupLink, register } from '../domain/accounts.ts';
import { mountsOf } from '../domain/vaults.ts';
import { folderName, remoteOffersOf } from '../federation/shares.ts';
import { body, type Deps, type Env, optionalBody, param, userInfo } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { reposOwnedBy } from '../store/repos.ts';
import { deleteSessionByHash, sessionsOf } from '../store/sessions.ts';
import { sharesOfferedTo, sharesOwnedBy } from '../store/shares.ts';
import { localDirectory } from '../store/users.ts';
import { vaultsOf } from '../store/vaults.ts';

// docs/design/accounts.md. The rules are in domain/accounts.ts.

/** Before the session check. */
export function publicAccountRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { rate } = deps;

  r.post('/register', async (c) => {
    rate.byAddress(c);
    const b = await body(c, S.RegisterBody);
    return c.json(userInfo(await register(deps, b)), 201);
  });

  r.post('/login', async (c) => {
    rate.byAddress(c);
    const b = await body(c, S.LoginBody);
    rate.byName(b.username);
    const { token, user } = await logIn(deps, b);
    return c.json({ token, user: userInfo(user) });
  });

  r.post('/setup', async (c) => {
    rate.byAddress(c);
    const b = await body(c, S.SetupBody);
    const { token, user, vaultId } = logInWithSetupLink(deps, b);
    return c.json({ token, user: userInfo(user), vault_id: vaultId } satisfies SetupResponse);
  });

  return r;
}

/** After the session check. */
export function accountRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, config, repos, rate, snapshots } = deps;

  r.post('/logout', (c) => {
    deleteSessionByHash(db, c.get('sessionHash'));
    return c.body(null, 204);
  });

  /** The recipients for a share, without those at peers (GET /peers/users). */
  r.get('/users', (c) => {
    const others = localDirectory<FederationUser>(db).filter((u) => u.username !== c.get('user').username);
    return c.json(others.map((u) => ({ address: u.username, author_name: u.author_name })) satisfies UsersResponse);
  });

  r.get('/sessions', (c) => {
    const sessions = sessionsOf<Omit<SessionInfo, 'current'>>(db, c.get('user').id).map(
      ({ token_hash, ...s }): SessionInfo => ({ ...s, current: token_hash === c.get('sessionHash') }),
    );
    return c.json(sessions);
  });

  /** If it is the current session, this is a logout. */
  r.delete('/sessions/:id', async (c) => {
    await endSession(deps, c.get('user'), param(c, 'id'), 'own');
    return c.body(null, 204);
  });

  r.post('/setup-links', async (c) => {
    const b = await optionalBody(c, S.OwnSetupLinkBody);
    return c.json(ownSetupLink(deps, c.get('user'), b), 201);
  });

  r.get('/me', async (c) => {
    const user = c.get('user');
    const vaults: VaultInfo[] = vaultsOf(db, user.id).map((v) => ({
      id: v.id,
      name: v.name,
      mounts: mountsOf(db, repos, v.id),
    }));
    const repoRows = reposOwnedBy(db, user.id);
    const owned: OwnedShareInfo[] = sharesOwnedBy(db, user.id).map((s) => ({
      id: s.id,
      repo_id: s.repo_id,
      path: s.path,
      recipient: s.recipient,
      mode: s.mode,
      state: s.state,
    }));
    const offered: OfferedShareInfo[] = sharesOfferedTo(db, user.id).map((s) => ({
      id: s.id,
      shared_by: s.shared_by,
      folder_name: folderName(s.path),
      mode: s.mode,
      state: s.state,
    }));
    const me: MeResponse = {
      limits: {
        max_file_bytes: config.maxFileBytes,
        max_commit_bytes: LIMITS.maxCommitBytes,
        max_inline_bytes: LIMITS.maxInlineBytes,
        max_piece_bytes: LIMITS.pieceBytes,
        max_changes_per_commit: LIMITS.maxChangesPerCommit,
        max_snapshot_bytes: snapshotLimits(config).maxBytes,
        snapshot_quota_bytes: snapshotLimits(config).quotaBytes,
      },
      user: userInfo(user),
      vaults,
      repos: await Promise.all(repoRows.map((r) => repos.info(r))),
      shares_owned: owned,
      shares_offered: offered,
      remote_offers: remoteOffersOf(db, user.id),
      snapshots: snapshots.of(user.id),
    };
    return c.json(me);
  });

  r.patch('/me', async (c) => {
    const b = await body(c, S.PatchMeBody);
    // A stolen session must not try passwords as frequently as other requests.
    if (b.password) rate.byName(`password of ${c.get('user').username}`);
    return c.json(userInfo(await changeOwnAccount(deps, c.get('user'), c.get('sessionHash'), b)));
  });

  return r;
}
