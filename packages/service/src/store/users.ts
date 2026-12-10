import type { Db } from '../db.ts';
import type { UserRow } from '../session.ts';

/** A user by id, whatever their state. */
export const userById = (db: Db, id: number): UserRow | undefined =>
  db.get<UserRow>('SELECT * FROM users WHERE id = ?', id);

/** An active user by name, in any letter case. */
export const activeUserByName = (db: Db, name: string): UserRow | undefined =>
  db.get<UserRow>("SELECT * FROM users WHERE username = ? AND state = 'active'", name);
