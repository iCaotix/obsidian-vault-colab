import type { Db } from '../db.ts';
import { notFound } from '../errors.ts';
import type { RepoManager } from '../repos.ts';
import { isRepoOwner } from '../store/owners.ts';
import type { RepoRow, VaultRow } from '../store/rows.ts';
import { vaultOf } from '../store/vaults.ts';

// The objects on which a user can act as their owner: their vaults, and the
// repos that they own. All other objects give 404. Thus a user cannot find the
// objects of other users.

export function ownedRepo(db: Db, repos: RepoManager, repoId: number, userId: number): RepoRow {
  const row = repos.row(repoId);
  if (!row || !isRepoOwner(db, repoId, userId)) throw notFound();
  return row;
}

export function ownVault(db: Db, vaultId: number, userId: number): VaultRow {
  const v = vaultOf(db, vaultId, userId);
  if (!v) throw notFound();
  return v;
}
