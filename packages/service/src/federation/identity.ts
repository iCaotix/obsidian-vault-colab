import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign, verify } from 'node:crypto';
import type { Config } from '../config.ts';
import { type Db, now } from '../db.ts';
import { decryptSecret, encryptSecret } from '../security.ts';

// Federation (design doc: Federation between services): who this service is
// to its peers. A name its admin sets, and an Ed25519 key pair made on first
// start, the private key kept encrypted under the master key like a repo
// credential. Peers check this service's requests against the public key.

/** A service's name: lower-case letters, digits, dots and dashes; not a domain, and needs none. */
export const SERVER_NAME = /^[a-z0-9]([a-z0-9.-]{0,62}[a-z0-9])?$/;

export interface ServiceIdentity {
  name: string;
  /** The raw 32-byte Ed25519 public key, base64url. */
  publicKey: string;
  privateKey: KeyObject;
}

/**
 * This service's name and key pair; the pair is made and stored on first use.
 * Throws when the name changed while there are active peers: they know the
 * service, and its users, by the old one.
 */
export function serviceIdentity(db: Db, config: Config): ServiceIdentity {
  const name = config.serverName ?? config.publicHost;
  const row = db.get<{ private_enc: Uint8Array; public_key: string; name: string | null }>(
    'SELECT private_enc, public_key, name FROM service_key WHERE id = 1',
  );
  if (row) {
    if (row.name !== name) {
      const peers = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM peers WHERE state = 'active'")!.n;
      if (row.name !== null && peers > 0) {
        throw new Error(
          `VAULT_COLAB_SERVER_NAME is ${name}, but ${peers} peer(s) know this service as ${row.name}: ` +
            'set it back, or end the peerings first',
        );
      }
      db.run('UPDATE service_key SET name = ? WHERE id = 1', name);
    }
    const der = Buffer.from(decryptSecret(config.masterKey, row.private_enc), 'base64');
    return {
      name,
      publicKey: row.public_key,
      privateKey: createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }),
    };
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'jwk' }).x!;
  const der = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  db.run(
    'INSERT INTO service_key (id, private_enc, public_key, name, created_at) VALUES (1, ?, ?, ?, ?)',
    encryptSecret(config.masterKey, der),
    raw,
    name,
    now(),
  );
  return { name, publicKey: raw, privateKey };
}

/** Sign bytes with this service's key: the signature, base64url. */
export function signBytes(identity: ServiceIdentity, data: Uint8Array): string {
  return sign(null, data, identity.privateKey).toString('base64url');
}

/** True when `signature` (base64url) is `publicKey`'s (raw, base64url) over `data`. */
export function verifyBytes(publicKey: string, data: Uint8Array, signature: string): boolean {
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    return verify(null, data, key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}
