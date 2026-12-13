import {
  argon2,
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/** A random bearer secret that is safe in URLs. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** The stored form of a token. The service never stores the token (design doc: sessions, invites). */
export function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// --- passwords: Argon2id, the minimum profile of OWASP --------------------

interface ArgonParams {
  memory: number;
  passes: number;
  parallelism: number;
  tagLength: number;
}

const ARGON: ArgonParams = { memory: 19456, passes: 2, parallelism: 1, tagLength: 32 };

function argon2id(password: string, nonce: Buffer, p: ArgonParams = ARGON): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2('argon2id', { message: password, nonce, ...p }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** PHC string: $argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await argon2id(password, salt);
  return `$argon2id$v=19$m=${ARGON.memory},t=${ARGON.passes},p=${ARGON.parallelism}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export async function verifyPassword(password: string, phc: string): Promise<boolean> {
  const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([\w-]+)\$([\w-]+)$/.exec(phc);
  if (!m) return false;
  const expected = Buffer.from(m[5]!, 'base64url');
  const actual = await argon2id(password, Buffer.from(m[4]!, 'base64url'), {
    memory: Number(m[1]),
    passes: Number(m[2]),
    parallelism: Number(m[3]),
    tagLength: expected.length,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// --- stored secrets: AES-256-GCM with the master key -----------------------

/** iv (12) | tag (16) | ciphertext. */
export function encryptSecret(masterKey: Buffer, plaintext: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey, iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function decryptSecret(masterKey: Buffer, blob: Uint8Array): string {
  const buf = Buffer.from(blob);
  const decipher = createDecipheriv('aes-256-gcm', masterKey, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}

// --- live document ids -------------------------------------------------------

/**
 * The opaque id of the live document of a file: an HMAC of the repo id and the
 * repo path, with a key from the master key. All the users with access to the
 * file get the same id. The id gives no data about the repo or the path.
 */
export function liveDocumentId(masterKey: Buffer, repoId: number, repoPath: string): string {
  const key = Buffer.from(hkdfSync('sha256', masterKey, '', 'vault-colab live document id', 32));
  return createHmac('sha256', key).update(`${repoId}\0${repoPath}`).digest('base64url');
}
