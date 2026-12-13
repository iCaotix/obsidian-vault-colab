import type { VaultInfo } from '@vault-colab/shared';
import { Hono } from 'hono';
import { ownedRepo, ownVault } from '../domain/ownership.ts';
import { mountsOf, setRoot } from '../domain/vaults.ts';
import { conflict } from '../errors.ts';
import { body, type Deps, type Env, param } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { clearRootMount } from '../store/mounts.ts';
import { deleteVault, insertVault, renameVault, vaultNamed } from '../store/vaults.ts';

// The vaults of a user (design doc: Vaults). These routes make, rename and
// delete vaults, and set their repo.

export function vaultRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, repos, mounts, audit } = deps;

  r.post('/vaults', async (c) => {
    const { name } = await body(c, S.NameBody);
    const userId = c.get('user').id;
    if (vaultNamed(db, userId, name)) throw conflict('vault_exists');
    const vaultId = insertVault(db, userId, name);
    audit.record(c.get('user').username, 'vault.created', name);
    return c.json({ id: vaultId, name, mounts: [] } satisfies VaultInfo, 201);
  });

  r.patch('/vaults/:id', async (c) => {
    const vault = ownVault(db, param(c, 'id'), c.get('user').id);
    const { name } = await body(c, S.NameBody);
    renameVault(db, vault.id, name);
    audit.record(c.get('user').username, 'vault.renamed', name, `was ${vault.name}`);
    return c.json({ id: vault.id, name, mounts: mountsOf(db, repos, vault.id) } satisfies VaultInfo);
  });

  r.delete('/vaults/:id', (c) => {
    const vault = ownVault(db, param(c, 'id'), c.get('user').id);
    deleteVault(db, vault.id);
    audit.record(c.get('user').username, 'vault.deleted', vault.name);
    return c.body(null, 204);
  });

  r.put('/vaults/:id/root', async (c) => {
    const user = c.get('user');
    const vault = ownVault(db, param(c, 'id'), user.id);
    const { repo_id } = await body(c, S.RootBody);
    if (repo_id === null) {
      clearRootMount(db, vault.id);
      audit.record(user.username, 'vault.repo_set', vault.name, 'no repo');
      return c.json({ id: vault.id, name: vault.name, mounts: mountsOf(db, repos, vault.id) } satisfies VaultInfo);
    }
    const repo = ownedRepo(db, repos, repo_id, user.id);
    await setRoot(db, mounts, vault, repo);
    audit.record(user.username, 'vault.repo_set', vault.name, repo.url);
    return c.json({ id: vault.id, name: vault.name, mounts: mountsOf(db, repos, vault.id) } satisfies VaultInfo);
  });

  return r;
}
