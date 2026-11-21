// Git blob hashing, computed the same way on the device and on the service.
//
// Uses WebCrypto rather than node:crypto because the plugin also runs on
// Obsidian mobile, where Node's modules do not exist.

const encoder = new TextEncoder();

/** The object id Git gives `content` as a blob: sha1("blob <size>\0" + content). */
export async function gitBlobSha(content: Uint8Array): Promise<string> {
  const header = encoder.encode(`blob ${content.byteLength}\0`);
  const buf = new Uint8Array(header.byteLength + content.byteLength);
  buf.set(header, 0);
  buf.set(content, header.byteLength);
  const digest = await crypto.subtle.digest('SHA-1', buf);
  return toHex(new Uint8Array(digest));
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export const ZERO_SHA = '0000000000000000000000000000000000000000';

export function isSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}
