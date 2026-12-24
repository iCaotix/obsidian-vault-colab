import { ignoreProblems, NOT_LFS_TYPES, type VerifiedRepoInfo } from '@vault-collab/shared';
import { Hono } from 'hono';
import { ownedRepo } from '../domain/ownership.ts';
import { checkHost, credential, origin } from '../domain/repo-credentials.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { body, type Deps, type Env, optionalBody, param } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { deleteRootMountsOf } from '../store/mounts.ts';
import { addOwner, isRepoOwner, ownerCount, removeOwner } from '../store/owners.ts';
import { deleteRepo, insertRepo, moveRepo, setRepoSettings } from '../store/repos.ts';
import { sharesOfRepo } from '../store/shares.ts';
import { activeUserByName, userByName } from '../store/users.ts';

// Repos (docs/design/accounts.md, Connecting a repo).

export function repoRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, config, repos, audit } = deps;

  r.post('/repos', async (c) => {
    const user = c.get('user');
    const b = await body(c, S.RepoBody);
    await checkHost(config, b.auth_kind, b.url);
    const cred = await credential(config, b.auth_kind, b);
    const repoId = db.tx(() => {
      const newId = insertRepo(db, {
        url: b.url,
        branch: b.branch,
        authKind: b.auth_kind,
        secret: cred.secret,
        publicKey: cred.publicKey,
      });
      addOwner(db, newId, user.id, user.id);
      return newId;
    });
    audit.record(user.username, 'repo.connected', b.url, `branch ${b.branch}, ${b.auth_kind}`);
    return c.json(await repos.info(repos.row(repoId)!), 201);
  });

  r.post('/repos/:id/verify', async (c) => {
    const row = ownedRepo(db, repos, param(c, 'id'), c.get('user').id);
    const b = await optionalBody(c, S.VerifyBody);
    const verified = await repos.verify(row, b.accept_history === true);
    audit.record(
      c.get('user').username,
      'repo.verified',
      row.url,
      [verified.state, b.accept_history ? 'accepted a different history' : null].filter(Boolean).join(', '),
    );
    const gitignore = await repos.gitignore(verified);
    return c.json({ ...(await repos.info(verified)), gitignore } satisfies VerifiedRepoInfo);
  });

  r.patch('/repos/:id', async (c) => {
    const row = ownedRepo(db, repos, param(c, 'id'), c.get('user').id);
    const b = await body(c, S.PatchRepoBody);
    const problems = b.ignore === undefined ? [] : ignoreProblems(b.ignore);
    if (problems.length > 0) throw badRequest(problems.join('; '));
    const notLfs = (b.lfs_types ?? []).filter((t) => (NOT_LFS_TYPES as readonly string[]).includes(t));
    if (notLfs.length > 0)
      throw badRequest(`these types cannot go to LFS, because the service merges them: ${notLfs.join(', ')}`);
    if (b.lfs_types !== undefined && (b.url !== undefined || b.branch !== undefined)) {
      throw badRequest('change the LFS types and the location of the repo in two requests');
    }
    setRepoSettings(db, row.id, {
      sizeAlertStep: b.size_alert_step,
      autosave: b.autosave,
      autosaveIdleMinutes: b.autosave_idle_minutes,
      ignore: b.ignore?.trim(),
    });
    const url = b.url ?? row.url;
    const moved = b.url !== undefined || b.branch !== undefined;
    // A repo without a credential accepts local paths, also the clone of a
    // different repo. This is only for services that permit local remotes.
    if (b.url !== undefined && row.auth_kind === 'none' && !config.allowLocalRemotes) {
      throw badRequest('auth_kind none is only for local test remotes');
    }
    if (b.url !== undefined) await checkHost(config, row.auth_kind, url);
    // The token goes to the host in the URL. All the owners can change the URL.
    // Thus the token of one owner never goes to a new host that a different
    // owner enters.
    if (b.url !== undefined && row.auth_kind === 'https' && origin(url) !== origin(row.url) && b.token === undefined) {
      throw badRequest('after a move to a different host, the repo must get its username and token again');
    }
    // An SSH repo keeps its deploy key after a move. The owner adds the same key on the new host.
    const newCred =
      row.auth_kind !== 'none' && (b.rotate_key === true || b.username !== undefined || b.token !== undefined);
    if (moved || newCred) {
      const cred = newCred
        ? await credential(config, row.auth_kind, b)
        : { secret: row.secret_enc, publicKey: row.public_key };
      moveRepo(db, row.id, { url, branch: b.branch ?? row.branch, secret: cred.secret, publicKey: cred.publicKey });
      // The clone stays, because it contains the working copy. The verify step
      // moves the working copy into the new clone. Until then, nothing reads or
      // pushes through the repo.
      repos.forgetFetch(row.id);
    }
    const changed = [
      b.url !== undefined && b.url !== row.url ? `URL, before: ${row.url}` : null,
      b.branch !== undefined && b.branch !== row.branch ? `branch ${b.branch}` : null,
      b.rotate_key ? 'new deploy key' : null,
      b.token !== undefined ? 'new token' : null,
      b.size_alert_step ? 'size alert step' : null,
      b.autosave || b.autosave_idle_minutes ? 'automatic save' : null,
      b.ignore !== undefined ? 'ignore list' : null,
    ].filter(Boolean);
    if (b.lfs_types !== undefined) {
      await repos.setLfsTypes(repos.row(row.id)!, b.lfs_types, c.get('user').id);
      changed.push(b.lfs_types === null ? 'Git LFS off' : `Git LFS types ${b.lfs_types.join(' ') || 'none'}`);
    }
    if (changed.length > 0) audit.record(c.get('user').username, 'repo.changed', url, changed.join(', '));
    return c.json(await repos.info(repos.row(row.id)!));
  });

  r.delete('/repos/:id', async (c) => {
    const row = ownedRepo(db, repos, param(c, 'id'), c.get('user').id);
    // If the repo is deleted, its shares and their mounts also go away. The
    // folder of a recipient then becomes part of their own vault without a
    // message. If the owner stops the shares first, the next sync of the
    // recipients removes the folders correctly.
    const open = sharesOfRepo(db, row.id, ['offered', 'active', 'broken']).length;
    if (open > 0) throw conflict('repo_shared', `first, stop the shares of its ${open} folder(s)`);
    const unsaved = await repos.unsavedCount(row);
    if (unsaved > 0)
      throw conflict('unsaved_changes', `save first, because ${unsaved} file(s) are synced but not saved`);
    deleteRepo(db, row.id);
    await repos.removeClone(row.id);
    audit.record(c.get('user').username, 'repo.disconnected', row.url);
    return c.body(null, 204);
  });

  r.post('/repos/:id/owners', async (c) => {
    const user = c.get('user');
    const row = ownedRepo(db, repos, param(c, 'id'), user.id);
    const b = await body(c, S.OwnerBody);
    const other = activeUserByName(db, b.username);
    if (!other) throw notFound('user_not_found');
    addOwner(db, row.id, other.id, user.id);
    audit.record(user.username, 'repo.owner_added', row.url, other.username);
    return c.json(await repos.info(row));
  });

  r.delete('/repos/:id/owners/:username', async (c) => {
    const row = ownedRepo(db, repos, param(c, 'id'), c.get('user').id);
    const other = userByName(db, c.req.param('username'));
    if (!other || !isRepoOwner(db, row.id, other.id)) throw notFound();
    if (ownerCount(db, row.id) <= 1) throw conflict('last_owner', 'you cannot remove the last owner');
    db.tx(() => {
      removeOwner(db, row.id, other.id);
      deleteRootMountsOf(db, row.id, other.id);
    });
    audit.record(c.get('user').username, 'repo.owner_removed', row.url, other.username);
    return c.json(await repos.info(row));
  });

  return r;
}
