import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign, verify } from 'node:crypto';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { decryptSecret, encryptSecret } from '../security.ts';
import { insertServiceKey, serviceKey, setServiceName } from '../store/federation.ts';
import { activePeerCount } from '../store/peers.ts';

// Federation (design doc: Federation between services): the identity of this
// service for its peers. It has a name that its admin sets, and an Ed25519 key
// pair that the service makes at the first start. The master key encrypts the
// private key, the same as a repo credential. Peers use the public key to
// verify the requests of this service.

/**
 * The name of a service: lower-case letters, digits, dots and dashes. It is not
 * a domain, and a domain is not necessary.
 */
export const SERVER_NAME = /^[a-z0-9]([a-z0-9.-]{0,62}[a-z0-9])?$/;

export interface ServiceIdentity {
  name: string;
  /** The raw 32-byte Ed25519 public key, base64url. */
  publicKey: string;
  privateKey: KeyObject;
}

/**
 * The name and the key pair of this service. The first use makes and stores the
 * pair. Throws if the name changed while there are active peers, because they
 * identify the service and its users by the old name.
 */
export function serviceIdentity(db: Db, config: Config): ServiceIdentity {
  const name = config.serverName ?? config.publicHost;
  const row = serviceKey(db);
  if (row) {
    if (row.name !== name) {
      const peers = activePeerCount(db);
      if (row.name !== null && peers > 0) {
        throw new Error(
          `VAULT_COLAB_SERVER_NAME is ${name}, but ${peers} peer(s) know this service as ${row.name}. ` +
            'Change it back, or end the peerings first',
        );
      }
      setServiceName(db, name);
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
  insertServiceKey(db, encryptSecret(config.masterKey, der), raw, name);
  return { name, publicKey: raw, privateKey };
}

/** Signs bytes with the key of this service. Returns the signature in base64url. */
export function signBytes(identity: ServiceIdentity, data: Uint8Array): string {
  return sign(null, data, identity.privateKey).toString('base64url');
}

/** True when `signature` (base64url) is a valid signature of `data` with `publicKey` (raw, base64url). */
export function verifyBytes(publicKey: string, data: Uint8Array, signature: string): boolean {
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    return verify(null, data, key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}
