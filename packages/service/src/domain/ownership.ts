import type { Db } from '../db.ts';
import { notFound } from '../errors.ts';
import type { RepoManager } from '../repos.ts';
import { isRepoOwner } from '../store/owners.ts';
import type { RepoRow, VaultRow } from '../store/rows.ts';
import { vaultOf } from '../store/vaults.ts';

// What a user may act on as theirs: their own vaults, and the repos they own.
// Anything else is 404, so nobody can probe other people's.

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
