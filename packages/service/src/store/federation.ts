import { type Db, now } from '../db.ts';

// Tables of federation that only it uses: service_key, this service's name
// and key pair; assertion_uses, the assertions a peer's users already traded
// for a session here.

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

/** Take an assertion's id; false when it was taken before. Expired ones go first. */
export function useAssertion(db: Db, jti: string, expiresAt: string): boolean {
  db.run('DELETE FROM assertion_uses WHERE expires_at < ?', now());
  return db.run('INSERT OR IGNORE INTO assertion_uses (jti, expires_at) VALUES (?, ?)', jti, expiresAt).changes > 0;
}
