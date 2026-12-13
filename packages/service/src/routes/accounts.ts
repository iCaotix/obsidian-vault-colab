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
} from '@vault-colab/shared';
import { Hono } from 'hono';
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

// Accounts and sessions (design doc: Accounts): registration with an invite,
// the login with a password or a setup link, and the actions of a user on their
// own account. The rules are in domain/accounts.ts.

/** Before the session check: registration, login, and setup links. */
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

  /**
   * A setup link that opened on a device. Exchanges its one-time code for a
   * session there, and gives the vault that the admin selected (design doc:
   * Accounts, setup links).
   */
  r.post('/setup', async (c) => {
    rate.byAddress(c);
    const b = await body(c, S.SetupBody);
    const { token, user, vaultId } = logInWithSetupLink(deps, b);
    return c.json({ token, user: userInfo(user), vault_id: vaultId } satisfies SetupResponse);
  });

  return r;
}

/** After the session check: the account, the sessions and the vaults of the user. */
export function accountRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, config, repos, rate } = deps;

  r.post('/logout', (c) => {
    deleteSessionByHash(db, c.get('sessionHash'));
    return c.body(null, 204);
  });

  /**
   * The users of this service with whom this user can share a folder. GET
   * /peers/users gives the users of peers. The answer contains no email
   * addresses.
   */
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

  /** Ends a session of the user, for example of a lost device. If it is the current session, this is a logout. */
  r.delete('/sessions/:id', (c) => {
    endSession(deps, c.get('user'), param(c, 'id'), 'own');
    return c.body(null, 204);
  });

  /**
   * A setup link for a second device of the user, as a QR code that the device
   * scans (design doc: Accounts, setup links).
   */
  r.post('/setup-links', async (c) => {
    const b = await optionalBody(c, S.OwnSetupLinkBody);
    return c.json(ownSetupLink(deps, c.get('user'), b), 201);
  });

  r.get('/me', (c) => {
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
      },
      user: userInfo(user),
      vaults,
      repos: repoRows.map((r) => repos.info(r)),
      shares_owned: owned,
      shares_offered: offered,
      remote_offers: remoteOffersOf(db, user.id),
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
