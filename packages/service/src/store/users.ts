import type { AdminUserInfo } from '@vault-colab/shared';
import { type Db, now } from '../db.ts';
import type { UserRow } from './rows.ts';

// The users table: the accounts of this service, and the remote users, who
// belong to a peer (federation).

/** A user by id, in all states. */
export const userById = (db: Db, id: number): UserRow | undefined =>
  db.get<UserRow>('SELECT * FROM users WHERE id = ?', id);

/** A user by name, in all states. Letter case has no effect. */
export const userByName = (db: Db, name: string): UserRow | undefined =>
  db.get<UserRow>('SELECT * FROM users WHERE username = ?', name);

/** An active user by name. Letter case has no effect. */
export const activeUserByName = (db: Db, name: string): UserRow | undefined =>
  db.get<UserRow>("SELECT * FROM users WHERE username = ? AND state = 'active'", name);

/** An active user of this service, not of a peer. */
export const activeLocalUserByName = (db: Db, name: string): UserRow | undefined =>
  db.get<UserRow>("SELECT * FROM users WHERE username = ? AND peer_id IS NULL AND state = 'active'", name);

/** An active remote user of a peer, by their name here, `name@server`. */
export const activeRemoteUser = (db: Db, username: string, peerId: number): UserRow | undefined =>
  db.get<UserRow>("SELECT * FROM users WHERE username = ? AND peer_id = ? AND state = 'active'", username, peerId);

export const userCount = (db: Db): number => db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')!.n;

/** Adds a new user. An account with an empty password hash has only setup links. A remote user has `!`. */
export function insertUser(
  db: Db,
  u: {
    username: string;
    passwordHash: string;
    authorName: string;
    authorEmail: string;
    isAdmin?: boolean;
    invitedBy?: number | null;
    peerId?: number | null;
  },
): number {
  return db.run(
    `INSERT INTO users (username, password_hash, author_name, author_email, is_admin, invited_by, peer_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    u.username,
    u.passwordHash,
    u.authorName,
    u.authorEmail,
    u.isAdmin ? 1 : 0,
    u.invitedBy ?? null,
    u.peerId ?? null,
    now(),
  ).id;
}

export const setPassword = (db: Db, id: number, hash: string): void =>
  void db.run('UPDATE users SET password_hash = ? WHERE id = ?', hash, id);

export const setAuthorName = (db: Db, id: number, name: string): void =>
  void db.run('UPDATE users SET author_name = ? WHERE id = ?', name, id);

export const setAuthorEmail = (db: Db, id: number, email: string): void =>
  void db.run('UPDATE users SET author_email = ? WHERE id = ?', email, id);

export const setAdmin = (db: Db, id: number, isAdmin: boolean): void =>
  void db.run('UPDATE users SET is_admin = ? WHERE id = ?', isAdmin ? 1 : 0, id);

export const setUserState = (db: Db, id: number, state: UserRow['state']): void =>
  void db.run('UPDATE users SET state = ? WHERE id = ?', state, id);

/** Updates a remote user from the current list of their peer, and makes them active again. */
export const refreshRemoteUser = (db: Db, id: number, peerId: number, authorName: string, authorEmail: string): void =>
  void db.run(
    "UPDATE users SET peer_id = ?, author_name = ?, author_email = ?, state = 'active' WHERE id = ?",
    peerId,
    authorName,
    authorEmail,
    id,
  );

/** Disables all the remote users of a peer. They stay as authors in the history. */
export const disablePeerUsers = (db: Db, peerId: number): void =>
  void db.run("UPDATE users SET state = 'disabled' WHERE peer_id = ?", peerId);

/**
 * Deletes a user and all the rows that refer to them: their vaults, ownerships,
 * invites and peer invites, and the shares to and from them. Other rows that
 * the user made stay, without the name of the user. Runs inside the transaction
 * of the caller.
 */
export function deleteUser(db: Db, id: number): void {
  db.run('DELETE FROM shares WHERE recipient_id = ? OR created_by = ?', id, id);
  db.run('DELETE FROM vaults WHERE user_id = ?', id);
  db.run('DELETE FROM repo_owners WHERE user_id = ?', id);
  db.run('UPDATE repo_owners SET added_by = NULL WHERE added_by = ?', id);
  db.run('DELETE FROM invites WHERE created_by = ?', id);
  db.run('UPDATE invites SET used_by = NULL WHERE used_by = ?', id);
  db.run('UPDATE users SET invited_by = NULL WHERE invited_by = ?', id);
  db.run('UPDATE peers SET created_by = NULL WHERE created_by = ?', id);
  db.run('DELETE FROM peer_invites WHERE created_by = ?', id);
  db.run('DELETE FROM users WHERE id = ?', id);
}

/** All the accounts, for the admin page. They contain no hashes, and only tell if there is a password. */
export const userList = (db: Db): AdminUserInfo[] =>
  db.all<AdminUserInfo>(
    `SELECT id, username, author_name, author_email, is_admin, state, created_at,
       password_hash != '' AS has_password, peer_id IS NOT NULL AS remote
     FROM users ORDER BY id`,
  );

/**
 * The active users of this service, as peers see them (GET
 * /federation/v1/users) and as its own users see them (GET /users).
 */
export const localDirectory = <T>(db: Db): T[] =>
  db.all<T>(
    `SELECT username, author_name, author_email FROM users
     WHERE peer_id IS NULL AND state = 'active' ORDER BY username`,
  );
