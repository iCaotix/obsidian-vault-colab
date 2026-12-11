import type { Db } from '../db.ts';
import type { MountRow } from './rows.ts';

// The mounts table: what a vault holds. Its root, a repo; shares, a folder
// of another user's repo; remote mounts, a share from a peer's user.

/** A mount, with the user whose vault holds it. */
export const mountWithUser = (db: Db, id: number) =>
  db.get<MountRow & { user_id: number }>(
    'SELECT m.*, v.user_id FROM mounts m JOIN vaults v ON v.id = m.vault_id WHERE m.id = ?',
    id,
  );

/** A vault's mounts: remote, root, share, each kind by name. */
export const mountsInVault = (db: Db, vaultId: number): MountRow[] =>
  db.all<MountRow>('SELECT * FROM mounts WHERE vault_id = ? ORDER BY kind, name', vaultId);

export const rootMountOf = (db: Db, vaultId: number): MountRow | undefined =>
  db.get<MountRow>("SELECT * FROM mounts WHERE vault_id = ? AND kind = 'root'", vaultId);

/** The names of a vault's top-level folders that are mounts of their own. */
export const shareMountNames = (db: Db, vaultId: number): string[] =>
  db
    .all<{ name: string }>("SELECT name FROM mounts WHERE vault_id = ? AND kind IN ('share', 'remote')", vaultId)
    .map((m) => m.name);

export const vaultHasMounts = (db: Db, vaultId: number): boolean =>
  db.get('SELECT 1 AS x FROM mounts WHERE vault_id = ?', vaultId) !== undefined;

/** A vault's mount of a share, if it has one. */
export const shareMountIn = (db: Db, vaultId: number, shareId: number): number | undefined =>
  db.get<{ id: number }>('SELECT id FROM mounts WHERE vault_id = ? AND share_id = ?', vaultId, shareId)?.id;

/** A vault's mount of an offer from a peer, if it has one. */
export const offerMountIn = (db: Db, vaultId: number, offerId: number): number | undefined =>
  db.get<{ id: number }>('SELECT id FROM mounts WHERE vault_id = ? AND offer_id = ?', vaultId, offerId)?.id;

/** Make a repo a vault's root, in place of the one it had. Runs inside the caller's transaction. */
export function setRootMount(db: Db, vaultId: number, repoId: number): void {
  clearRootMount(db, vaultId);
  db.run("INSERT INTO mounts (vault_id, kind, repo_id) VALUES (?, 'root', ?)", vaultId, repoId);
}

export const clearRootMount = (db: Db, vaultId: number): void =>
  void db.run("DELETE FROM mounts WHERE vault_id = ? AND kind = 'root'", vaultId);

/** A user's vaults lose a repo as their root, when the user stops owning it. */
export const deleteRootMountsOf = (db: Db, repoId: number, userId: number): void =>
  void db.run(
    "DELETE FROM mounts WHERE kind = 'root' AND repo_id = ? AND vault_id IN (SELECT id FROM vaults WHERE user_id = ?)",
    repoId,
    userId,
  );

export const insertShareMount = (db: Db, vaultId: number, shareId: number, name: string): number =>
  db.run("INSERT INTO mounts (vault_id, kind, share_id, name) VALUES (?, 'share', ?, ?)", vaultId, shareId, name).id;

export const insertRemoteMount = (
  db: Db,
  vaultId: number,
  offerId: number,
  remoteMountId: number,
  name: string,
): number =>
  db.run(
    "INSERT INTO mounts (vault_id, kind, offer_id, remote_mount_id, name) VALUES (?, 'remote', ?, ?, ?)",
    vaultId,
    offerId,
    remoteMountId,
    name,
  ).id;

export const renameMount = (db: Db, id: number, name: string): void =>
  void db.run('UPDATE mounts SET name = ? WHERE id = ?', name, id);

export const deleteMount = (db: Db, id: number): void => void db.run('DELETE FROM mounts WHERE id = ?', id);

/**
 * The mounts that reach a repo under the access rules, with their user: its
 * owners' root mounts, and the mounts of its accepted shares with the shared
 * folder as `prefix`.
 */
export const mountsReaching = (db: Db, repoId: number) =>
  db.all<{ mount_id: number; user_id: number; prefix: string | null }>(
    `SELECT m.id AS mount_id, v.user_id, NULL AS prefix
       FROM mounts m JOIN vaults v ON v.id = m.vault_id
       JOIN repo_owners o ON o.repo_id = m.repo_id AND o.user_id = v.user_id
      WHERE m.kind = 'root' AND m.repo_id = ?
     UNION ALL
     SELECT m.id, v.user_id, s.path
       FROM mounts m JOIN vaults v ON v.id = m.vault_id JOIN shares s ON s.id = m.share_id
      WHERE m.kind = 'share' AND s.repo_id = ? AND s.recipient_id = v.user_id AND s.state IN ('active', 'broken')`,
    repoId,
    repoId,
  );
