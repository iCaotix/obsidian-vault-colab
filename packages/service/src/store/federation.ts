import { type Db, now } from '../db.ts';

// Tables that only federation uses. service_key contains the name and the key
// pair of this service. assertion_uses contains the assertions that users of
// peers already exchanged for a session here.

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

/** Uses the id of an assertion. Returns false if it is already used. First deletes the expired ids. */
export function useAssertion(db: Db, jti: string, expiresAt: string): boolean {
  db.run('DELETE FROM assertion_uses WHERE expires_at < ?', now());
  return db.run('INSERT OR IGNORE INTO assertion_uses (jti, expires_at) VALUES (?, ?)', jti, expiresAt).changes > 0;
}
