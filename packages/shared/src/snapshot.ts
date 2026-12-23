// The encrypted file of a web page (docs/design/web-pages.md, The bundle). The device
// seals the HTML document, the service keeps the result, and the viewer opens it
// with the key from the link. The service keeps the key only for the devices of
// the user (SnapshotShare), and does not open a page.
//
// File: MAGIC, VERSION, 12 bytes IV, then AES-256-GCM of the gzip of the UTF-8
// document. MAGIC and VERSION are the additional data of GCM. Thus a change to
// any byte gives an error.
//
// This uses WebCrypto and CompressionStream, because Node, Obsidian mobile and
// the browser of a reader all have them. A browser has WebCrypto only on HTTPS
// and on localhost. For a service on plain HTTP, the viewer gives a decrypt
// function in JavaScript.

const MAGIC = [0x56, 0x43, 0x53, 0x4e]; // "VCSN"
const VERSION = 1;
const HEADER_BYTES = MAGIC.length + 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** The id that the service gives: 128 random bits as base64url. */
export const SNAPSHOT_ID = /^[A-Za-z0-9_-]{22}$/;

/** The key: 256 random bits as base64url. */
export const SNAPSHOT_KEY = /^[A-Za-z0-9_-]{43}$/;

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

/** A new random key, as the text after `#` in the link. */
export function newSnapshotKey(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(KEY_BYTES)));
}

/** The link that a person opens: `{service}/s/{id}#{key}`. */
export function snapshotLink(serviceUrl: string, id: string, key: string): string {
  return `${serviceUrl.replace(/\/+$/, '')}/s/${encodeURIComponent(id)}#${key}`;
}

/** Compresses and encrypts the HTML document of a snapshot. */
export async function sealSnapshot(html: string, key: string): Promise<Uint8Array<ArrayBuffer>> {
  const plain = await transform(new TextEncoder().encode(html), new CompressionStream('gzip'));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const header = Uint8Array.from([...MAGIC, VERSION]);
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: header },
    await importKey(rawKey(key), 'encrypt'),
    plain,
  );
  const out = new Uint8Array(HEADER_BYTES + IV_BYTES + cipher.byteLength);
  out.set(header, 0);
  out.set(iv, HEADER_BYTES);
  out.set(new Uint8Array(cipher), HEADER_BYTES + IV_BYTES);
  return out;
}

/** AES-256-GCM decryption. It throws if the tag is not correct. */
export type GcmDecrypt = (
  key: Uint8Array<ArrayBuffer>,
  iv: Uint8Array<ArrayBuffer>,
  additionalData: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
) => Uint8Array | Promise<Uint8Array>;

/**
 * Decrypts and decompresses a sealed snapshot. Throws SnapshotError for a changed file or an incorrect key.
 * `fallback` decrypts where there is no WebCrypto.
 */
export async function openSnapshot(data: Uint8Array, key: string, fallback?: GcmDecrypt): Promise<string> {
  if (data.byteLength < HEADER_BYTES + IV_BYTES + TAG_BYTES || MAGIC.some((b, i) => data[i] !== b)) {
    throw new SnapshotError('This is not a snapshot');
  }
  if (data[MAGIC.length] !== VERSION) {
    throw new SnapshotError(`The snapshot has the unknown format version ${data[MAGIC.length]}`);
  }
  const raw = rawKey(key);
  const iv = data.slice(HEADER_BYTES, HEADER_BYTES + IV_BYTES);
  const additionalData = data.slice(0, HEADER_BYTES);
  const cipher = data.slice(HEADER_BYTES + IV_BYTES);
  const decrypt: GcmDecrypt | undefined = globalThis.crypto?.subtle ? webCryptoDecrypt : fallback;
  if (!decrypt) throw new Error('This browser cannot decrypt AES-GCM');
  let plain: Uint8Array;
  try {
    plain = await decrypt(raw, iv, additionalData, cipher);
  } catch {
    throw new SnapshotError('The key is incorrect, or the snapshot was changed');
  }
  try {
    const html = await transform(new Uint8Array(plain), new DecompressionStream('gzip'));
    return new TextDecoder('utf-8', { fatal: true }).decode(html);
  } catch {
    throw new SnapshotError('The content of the snapshot is not valid');
  }
}

function rawKey(key: string): Uint8Array<ArrayBuffer> {
  const raw = fromBase64Url(key);
  if (raw?.byteLength !== KEY_BYTES) throw new SnapshotError('The key is not valid');
  return raw;
}

function importKey(raw: Uint8Array<ArrayBuffer>, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);
}

const webCryptoDecrypt: GcmDecrypt = async (key, iv, additionalData, data) =>
  new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, await importKey(key, 'decrypt'), data),
  );

async function transform(bytes: Uint8Array<ArrayBuffer>, stream: TransformStream<BufferSource, Uint8Array>) {
  const out = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}
