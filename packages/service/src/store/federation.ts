import { type Db, now } from '../db.ts';

export const serviceKey = (db: Db) =>
  db.get<{ private_enc: Uint8Array; public_key: string; name: string | null }>(
    'SELECT private_enc, public_key, name FROM service_key WHERE id = 1',
  );

export const insertServiceKey = (db: Db, privateEnc: Uint8Array, publicKey: string, name: string): void =>
  void db.run(
    'INSERT INTO service_key (id, private_enc, public_key, name, created_at) VALUES (1, ?, ?, ?, ?)',
    privateEnc,
    publicKey,
    name,
    now(),
  );

export const setServiceName = (db: Db, name: string): void =>
  void db.run('UPDATE service_key SET name = ? WHERE id = 1', name);

/** Returns false if the id is already used. */
export function useAssertion(db: Db, jti: string, expiresAt: string): boolean {
  db.run('DELETE FROM assertion_uses WHERE expires_at < ?', now());
  return db.run('INSERT OR IGNORE INTO assertion_uses (jti, expires_at) VALUES (?, ?)', jti, expiresAt).changes > 0;
}
