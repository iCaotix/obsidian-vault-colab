import type { AdminInviteInfo } from '@vault-colab/shared';
import { type Db, now } from '../db.ts';
import type { InviteRow } from './rows.ts';

// The invites table: the invites that the admin makes for the registration of
// users. It contains only the hash of the token.

export const insertInvite = (
  db: Db,
  tokenHash: string,
  createdBy: number,
  expiresAt: string,
  label: string | null,
): number =>
  db.run(
    'INSERT INTO invites (token_hash, created_by, created_at, expires_at, label) VALUES (?, ?, ?, ?, ?)',
    tokenHash,
    createdBy,
    now(),
    expiresAt,
    label,
  ).id;

export const inviteByHash = (db: Db, tokenHash: string): InviteRow | undefined =>
  db.get<InviteRow>('SELECT * FROM invites WHERE token_hash = ?', tokenHash);

export const markInviteUsed = (db: Db, id: number, userId: number): void =>
  void db.run('UPDATE invites SET used_by = ?, used_at = ? WHERE id = ?', userId, now(), id);

/** Revokes an invite that is not used. Returns false if there is none. */
export const deleteOpenInvite = (db: Db, id: number): boolean =>
  db.run('DELETE FROM invites WHERE id = ? AND used_at IS NULL', id).changes > 0;

/** Invites without their tokens, for the admin page. The newest invite is first. */
export const inviteList = (db: Db): AdminInviteInfo[] =>
  db.all<AdminInviteInfo>(
    `SELECT i.id, i.label, c.username AS created_by, i.created_at, i.expires_at, u.username AS used_by, i.used_at
     FROM invites i JOIN users c ON c.id = i.created_by LEFT JOIN users u ON u.id = i.used_by
     ORDER BY i.id DESC`,
  );
