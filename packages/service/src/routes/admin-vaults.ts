import type { VaultInfo } from '@vault-colab/shared';
import { Hono } from 'hono';
import { ownedRepo } from '../domain/ownership.ts';
import { setRoot } from '../domain/vaults.ts';
import { conflict, notFound } from '../errors.ts';
import { body, type Deps, type Env, param } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { clearRootMount, vaultHasMounts } from '../store/mounts.ts';
import { isRepoOwner } from '../store/owners.ts';
import { userById } from '../store/users.ts';
import { deleteVault, insertVault, renameVault, vaultNamed, vaultWithUser } from '../store/vaults.ts';

// Vaults of other users, from the admin page (design doc: Accounts, admin
// page). The admin makes and renames them, and deletes them while they are
// empty. The admin can also give a vault a repo that they own. The user of the
// vault then becomes an owner of that repo.

export function adminVaultRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, repos, mounts, audit } = deps;

  /** A vault of a user of this service, for the admin. */
  const userVault = (vaultId: number) => {
    const v = vaultWithUser(db, vaultId);
    if (!v || v.peer_id !== null) throw notFound();
    return v;
  };

  r.post('/admin/users/:id/vaults', async (c) => {
    const target = userById(db, param(c, 'id'));
    if (!target || target.peer_id !== null) throw notFound();
    const { name } = await body(c, S.NameBody);
    if (vaultNamed(db, target.id, name)) throw conflict('vault_exists');
    const vaultId = insertVault(db, target.id, name);
    audit.record(c.get('user').username, 'vault.created', name, `for ${target.username}`);
    return c.json({ id: vaultId, name, mounts: [] } satisfies VaultInfo, 201);
  });

  r.patch('/admin/vaults/:id', async (c) => {
    const vault = userVault(param(c, 'id'));
    const { name } = await body(c, S.NameBody);
    const named = vaultNamed(db, vault.user_id, name);
    if (named && named.id !== vault.id) throw conflict('vault_exists');
    renameVault(db, vault.id, name);
    audit.record(c.get('user').username, 'vault.renamed', name, `was ${vault.name}, of ${vault.username}`);
    return c.body(null, 204);
  });

  /** Only for an empty vault. If a vault has a repo or shared folders, its user must delete it, from a device. */
  r.delete('/admin/vaults/:id', (c) => {
    const vault = userVault(param(c, 'id'));
    if (vaultHasMounts(db, vault.id)) throw conflict('vault_in_use', 'the vault has a repo or shared folders');
    deleteVault(db, vault.id);
    audit.record(c.get('user').username, 'vault.deleted', vault.name, `of ${vault.username}`);
    return c.body(null, 204);
  });

  /**
   * Sets or clears the repo of a user's vault. The admin must own the repo. The
   * user of the vault becomes an owner of it, because this is necessary for the
   * root of a vault. After that, the admin can leave the repo.
   */
  r.put('/admin/vaults/:id/root', async (c) => {
    const admin = c.get('user');
    const vault = userVault(param(c, 'id'));
    const { repo_id } = await body(c, S.RootBody);
    if (repo_id === null) {
      clearRootMount(db, vault.id);
      audit.record(admin.username, 'vault.repo_set', vault.name, `of ${vault.username}: no repo`);
      return c.body(null, 204);
    }
    const repo = ownedRepo(db, repos, repo_id, admin.id);
    const newOwner = !isRepoOwner(db, repo.id, vault.user_id);
    await setRoot(db, mounts, vault, repo, { addedBy: admin.id });
    if (newOwner) audit.record(admin.username, 'repo.owner_added', repo.url, vault.username);
    audit.record(admin.username, 'vault.repo_set', vault.name, `of ${vault.username}: ${repo.url}`);
    return c.body(null, 204);
  });

  return r;
}
