import { ignoreProblems } from '@vault-colab/shared';
import { Hono } from 'hono';
import { ownedRepo } from '../domain/ownership.ts';
import { checkHost, credential, origin } from '../domain/repo-credentials.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { parseSshTarget } from '../git/ssh.ts';
import { body, type Deps, type Env, optionalBody, param } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { deleteRootMountsOf } from '../store/mounts.ts';
import { addOwner, isRepoOwner, ownerCount, removeOwner } from '../store/owners.ts';
import { deleteRepo, insertRepo, moveRepo, setRepoSettings } from '../store/repos.ts';
import { sharesOfRepo } from '../store/shares.ts';
import { activeUserByName, userByName } from '../store/users.ts';

// Repos (design doc: Connecting a repo, Co-owners): connected by any user,
// who becomes their owner; verified, moved, given a new credential, shared
// among owners, and disconnected.

export function repoRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, config, repos, audit } = deps;

  r.post('/repos', async (c) => {
    const user = c.get('user');
    const b = await body(c, S.RepoBody);
    await checkHost(config, b.auth_kind, b.url);
    const cred = await credential(config, b.auth_kind, b.url, b);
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
    return c.json(repos.info(repos.row(repoId)!), 201);
  });

  r.post('/repos/:id/verify', async (c) => {
    const row = ownedRepo(db, repos, param(c, 'id'), c.get('user').id);
    const b = await optionalBody(c, S.VerifyBody);
    const verified = await repos.verify(row, b.accept_history === true);
    audit.record(
      c.get('user').username,
      'repo.verified',
      row.url,
      [verified.state, b.accept_history ? 'a different history taken' : null].filter(Boolean).join(', '),
    );
    return c.json(repos.info(verified));
  });

  r.patch('/repos/:id', async (c) => {
    const row = ownedRepo(db, repos, param(c, 'id'), c.get('user').id);
    const b = await body(c, S.PatchRepoBody);
    const problems = b.ignore === undefined ? [] : ignoreProblems(b.ignore);
    if (problems.length > 0) throw badRequest(problems.join('; '));
    setRepoSettings(db, row.id, {
      sizeAlertStep: b.size_alert_step,
      autosave: b.autosave,
      autosaveIdleMinutes: b.autosave_idle_minutes,
      ignore: b.ignore?.trim(),
    });
    const url = b.url ?? row.url;
    const moved = b.url !== undefined || b.branch !== undefined;
    if (b.url !== undefined && row.auth_kind === 'ssh' && !parseSshTarget(url)) {
      throw badRequest('an SSH repo needs an ssh:// or user@host:path URL');
    }
    // A repo without a credential takes local paths, another repo's clone
    // included: only where local remotes are allowed now, never in production.
    if (b.url !== undefined && row.auth_kind === 'none' && !config.allowLocalRemotes) {
      throw badRequest('auth_kind none is only for local test remotes');
    }
    if (b.url !== undefined && row.auth_kind === 'https' && !url.startsWith('https://')) {
      throw badRequest('an HTTPS repo needs an https:// URL');
    }
    // The token goes to whatever host the URL names. Any owner can change the
    // URL, so a token another owner pasted never follows it to a new host.
    if (b.url !== undefined && row.auth_kind === 'https' && origin(url) !== origin(row.url) && b.token === undefined) {
      throw badRequest('a repo on another host needs its username and token again');
    }
    if (b.url !== undefined) await checkHost(config, row.auth_kind, url);
    // A moved SSH repo keeps its deploy key: the owner adds the same key on the new host.
    const newCred =
      row.auth_kind !== 'none' && (b.rotate_key === true || b.username !== undefined || b.token !== undefined);
    if (moved || newCred) {
      const cred = newCred
        ? await credential(config, row.auth_kind, url, b)
        : { secret: row.secret_enc, publicKey: row.public_key };
      moveRepo(db, row.id, { url, branch: b.branch ?? row.branch, secret: cred.secret, publicKey: cred.publicKey });
      // The clone stays: it holds the working copy, which verify carries over
      // into the fresh clone (design doc: "Repo moves to another host"). Until
      // then the repo is unverified, and nothing reads or pushes through it.
      repos.forgetFetch(row.id);
    }
    const changed = [
      b.url !== undefined && b.url !== row.url ? `URL, was ${row.url}` : null,
      b.branch !== undefined && b.branch !== row.branch ? `branch ${b.branch}` : null,
      b.rotate_key ? 'new deploy key' : null,
      b.token !== undefined ? 'new token' : null,
      b.size_alert_step ? 'size alert step' : null,
      b.autosave || b.autosave_idle_minutes ? 'saves by itself' : null,
      b.ignore !== undefined ? 'ignore list' : null,
    ].filter(Boolean);
    if (changed.length > 0) audit.record(c.get('user').username, 'repo.changed', url, changed.join(', '));
    return c.json(repos.info(repos.row(row.id)!));
  });

  r.delete('/repos/:id', async (c) => {
    const row = ownedRepo(db, repos, param(c, 'id'), c.get('user').id);
    // Deleting the repo would take its shares and their mounts with it, and a
    // recipient's folder would quietly become part of their own vault. Stopping
    // the shares first gives recipients the usual clean-up at their next sync.
    const open = sharesOfRepo(db, row.id, ['offered', 'active', 'broken']).length;
    if (open > 0) throw conflict('repo_shared', `stop sharing its ${open} shared folder(s) first`);
    // The clone holds what is synced but not saved: disconnecting would lose it.
    const unsaved = await repos.unsavedCount(row);
    if (unsaved > 0) throw conflict('unsaved_changes', `save first: ${unsaved} file(s) are synced but not saved`);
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
    return c.json(repos.info(row));
  });

  r.delete('/repos/:id/owners/:username', (c) => {
    const row = ownedRepo(db, repos, param(c, 'id'), c.get('user').id);
    const other = userByName(db, c.req.param('username'));
    if (!other || !isRepoOwner(db, row.id, other.id)) throw notFound();
    if (ownerCount(db, row.id) <= 1) throw conflict('last_owner', 'the last owner cannot be removed');
    db.tx(() => {
      removeOwner(db, row.id, other.id);
      deleteRootMountsOf(db, row.id, other.id);
    });
    audit.record(c.get('user').username, 'repo.owner_removed', row.url, other.username);
    return c.json(repos.info(row));
  });

  return r;
}
