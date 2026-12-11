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
// page): created, renamed, deleted while empty, and given a repo the admin
// owns, whose owner the vault's user then becomes.

export function adminVaultRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, repos, mounts, audit } = deps;

  /** A vault of one of this service's own users, for the admin. */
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

  /** Only an empty vault: one with a repo or shared folders is the user's to delete, from a device. */
  r.delete('/admin/vaults/:id', (c) => {
    const vault = userVault(param(c, 'id'));
    if (vaultHasMounts(db, vault.id)) throw conflict('vault_in_use', 'the vault has a repo or shared folders');
    deleteVault(db, vault.id);
    audit.record(c.get('user').username, 'vault.deleted', vault.name, `of ${vault.username}`);
    return c.body(null, 204);
  });

  /**
   * Set or clear a user's vault repo. The repo must be one the admin owns,
   * and the vault's user becomes an owner of it, as the root of a vault
   * needs; the admin may leave the repo afterwards.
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
