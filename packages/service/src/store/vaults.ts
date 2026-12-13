import type { AdminVaultInfo } from '@vault-colab/shared';
import type { Db } from '../db.ts';
import type { VaultRow } from './rows.ts';

// The vaults table: the vaults of a user, by name.

export const vaultById = (db: Db, id: number): VaultRow | undefined =>
  db.get<VaultRow>('SELECT * FROM vaults WHERE id = ?', id);

/** A vault of this user. Undefined for the vaults of other users. */
export const vaultOf = (db: Db, id: number, userId: number): VaultRow | undefined =>
  db.get<VaultRow>('SELECT * FROM vaults WHERE id = ? AND user_id = ?', id, userId);

/** A vault of a user, by its name. */
export const vaultNamed = (db: Db, userId: number, name: string): VaultRow | undefined =>
  db.get<VaultRow>('SELECT * FROM vaults WHERE user_id = ? AND name = ?', userId, name);

/** A vault with the name of its user, and the peer of that user. */
export const vaultWithUser = (db: Db, id: number) =>
  db.get<VaultRow & { username: string; peer_id: number | null }>(
    'SELECT v.*, u.username, u.peer_id FROM vaults v JOIN users u ON u.id = v.user_id WHERE v.id = ?',
    id,
  );

export const vaultsOf = (db: Db, userId: number): VaultRow[] =>
  db.all<VaultRow>('SELECT * FROM vaults WHERE user_id = ? ORDER BY name', userId);

export const insertVault = (db: Db, userId: number, name: string): number =>
  db.run('INSERT INTO vaults (user_id, name) VALUES (?, ?)', userId, name).id;

/** The vault of a user with this name. If there is none, this makes it. */
export function ensureVault(db: Db, userId: number, name: string): number {
  db.run('INSERT OR IGNORE INTO vaults (user_id, name) VALUES (?, ?)', userId, name);
  return vaultNamed(db, userId, name)!.id;
}

export const renameVault = (db: Db, id: number, name: string): void =>
  void db.run('UPDATE vaults SET name = ? WHERE id = ?', name, id);

export const deleteVault = (db: Db, id: number): void => void db.run('DELETE FROM vaults WHERE id = ?', id);

/**
 * All the vaults, with their user, their repo, and the number of their mounts
 * and shared folders, for the admin page.
 */
export const vaultOverview = (db: Db): AdminVaultInfo[] =>
  db.all<AdminVaultInfo>(
    `SELECT v.id, v.user_id, u.username, u.peer_id IS NOT NULL AS remote, v.name,
       (SELECT COUNT(*) FROM mounts m WHERE m.vault_id = v.id) AS mounts,
       (SELECT m.repo_id FROM mounts m WHERE m.vault_id = v.id AND m.kind = 'root') AS repo_id,
       (SELECT COUNT(*) FROM mounts m JOIN shares s ON s.id = m.share_id
         WHERE m.vault_id = v.id AND s.state IN ('active', 'broken')) AS shared_folders,
       (SELECT r.url FROM mounts m JOIN repos r ON r.id = m.repo_id WHERE m.vault_id = v.id AND m.kind = 'root') AS repo
     FROM vaults v JOIN users u ON u.id = v.user_id ORDER BY u.username, v.name`,
  );
