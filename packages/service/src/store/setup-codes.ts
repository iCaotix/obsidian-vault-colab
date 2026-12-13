import type { AdminSetupLinkInfo } from '@vault-colab/shared';
import { type Db, now } from '../db.ts';
import type { SetupCodeRow } from './rows.ts';

// The setup_codes table: the codes of setup links, only as hashes.

export const insertSetupCode = (
  db: Db,
  c: { codeHash: string; userId: number; vaultId: number | null; createdBy: number; expiresAt: string },
): number =>
  db.run(
    'INSERT INTO setup_codes (code_hash, user_id, vault_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    c.codeHash,
    c.userId,
    c.vaultId,
    c.createdBy,
    now(),
    c.expiresAt,
  ).id;

/** A valid code: not used, not expired, and of an active account of this service. */
export const workingSetupCode = (db: Db, codeHash: string): SetupCodeRow | undefined =>
  db.get<SetupCodeRow>(
    `SELECT c.* FROM setup_codes c JOIN users u ON u.id = c.user_id
     WHERE c.code_hash = ? AND c.used_at IS NULL AND c.expires_at >= ? AND u.state = 'active' AND u.peer_id IS NULL`,
    codeHash,
    now(),
  );

export const markSetupCodeUsed = (db: Db, id: number, deviceName: string): void =>
  void db.run('UPDATE setup_codes SET used_at = ?, used_device = ? WHERE id = ?', now(), deviceName, id);

/** The user of this code, if it is not used. Undefined if it is used or not known. */
export const openSetupCodeUser = (db: Db, id: number): string | undefined =>
  db.get<{ username: string }>(
    'SELECT u.username FROM setup_codes s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.used_at IS NULL',
    id,
  )?.username;

/** Revokes a code that is not used. Returns false if there is none. */
export const deleteOpenSetupCode = (db: Db, id: number): boolean =>
  db.run('DELETE FROM setup_codes WHERE id = ? AND used_at IS NULL', id).changes > 0;

export const deleteOpenSetupCodesOf = (db: Db, userId: number): void =>
  void db.run('DELETE FROM setup_codes WHERE user_id = ? AND used_at IS NULL', userId);

/** Revokes the unused codes that a user made for their own devices. The codes from the admin stay. */
export const deleteOpenOwnSetupCodesOf = (db: Db, userId: number): void =>
  void db.run('DELETE FROM setup_codes WHERE user_id = ? AND created_by = ? AND used_at IS NULL', userId, userId);

/** Setup links without their codes, for the admin page. The newest link is first. */
export const setupCodeList = (db: Db): AdminSetupLinkInfo[] =>
  db.all<AdminSetupLinkInfo>(
    `SELECT s.id, u.username, v.name AS vault, b.username AS created_by, s.created_at, s.expires_at,
       s.used_at, s.used_device
     FROM setup_codes s JOIN users u ON u.id = s.user_id LEFT JOIN vaults v ON v.id = s.vault_id
     LEFT JOIN users b ON b.id = s.created_by ORDER BY s.id DESC`,
  );
