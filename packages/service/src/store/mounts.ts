import type { Db } from '../db.ts';
import type { MountRow } from './rows.ts';

// The mounts table: the contents of a vault. The root mount is a repo. A share
// mount is a folder of a different user's repo. A remote mount is a share from
// a user of a peer.

/** A mount, with the user of its vault. */
export const mountWithUser = (db: Db, id: number) =>
  db.get<MountRow & { user_id: number }>(
    'SELECT m.*, v.user_id FROM mounts m JOIN vaults v ON v.id = m.vault_id WHERE m.id = ?',
    id,
  );

/** The mounts of a vault: remote, root, share, with each type sorted by name. */
export const mountsInVault = (db: Db, vaultId: number): MountRow[] =>
  db.all<MountRow>('SELECT * FROM mounts WHERE vault_id = ? ORDER BY kind, name', vaultId);

export const rootMountOf = (db: Db, vaultId: number): MountRow | undefined =>
  db.get<MountRow>("SELECT * FROM mounts WHERE vault_id = ? AND kind = 'root'", vaultId);

/** The names of the top-level folders of a vault that are mounts. */
export const shareMountNames = (db: Db, vaultId: number): string[] =>
  db
    .all<{ name: string }>("SELECT name FROM mounts WHERE vault_id = ? AND kind IN ('share', 'remote')", vaultId)
    .map((m) => m.name);

export const vaultHasMounts = (db: Db, vaultId: number): boolean =>
  db.get('SELECT 1 AS x FROM mounts WHERE vault_id = ?', vaultId) !== undefined;

/** The mount of a share in a vault, if there is one. */
export const shareMountIn = (db: Db, vaultId: number, shareId: number): number | undefined =>
  db.get<{ id: number }>('SELECT id FROM mounts WHERE vault_id = ? AND share_id = ?', vaultId, shareId)?.id;

/** The mount of an offer from a peer in a vault, if there is one. */
export const offerMountIn = (db: Db, vaultId: number, offerId: number): number | undefined =>
  db.get<{ id: number }>('SELECT id FROM mounts WHERE vault_id = ? AND offer_id = ?', vaultId, offerId)?.id;

/** Makes a repo the root of a vault and replaces the previous root. Runs inside the transaction of the caller. */
export function setRootMount(db: Db, vaultId: number, repoId: number): void {
  clearRootMount(db, vaultId);
  db.run("INSERT INTO mounts (vault_id, kind, repo_id) VALUES (?, 'root', ?)", vaultId, repoId);
}

export const clearRootMount = (db: Db, vaultId: number): void =>
  void db.run("DELETE FROM mounts WHERE vault_id = ? AND kind = 'root'", vaultId);

/** Removes a repo as the root of a user's vaults, when the user is no longer its owner. */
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
 * The mounts that have access to a repo under the access rules, with their
 * user. These are the root mounts of its owners, and the mounts of its accepted
 * shares with the shared folder as `prefix`.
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
