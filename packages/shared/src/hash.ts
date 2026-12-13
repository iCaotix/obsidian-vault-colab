// Calculates the Git blob hash. The device and the service use the same code.
//
// It uses WebCrypto and not node:crypto, because the plugin also operates on
// Obsidian mobile. The Node modules do not exist there.

const encoder = new TextEncoder();

/** The object id that Git gives to `content` as a blob: sha1("blob <size>\0" + content). */
export async function gitBlobSha(content: Uint8Array): Promise<string> {
  const header = encoder.encode(`blob ${content.byteLength}\0`);
  const buf = new Uint8Array(header.byteLength + content.byteLength);
  buf.set(header, 0);
  buf.set(content, header.byteLength);
  const digest = await crypto.subtle.digest('SHA-1', buf);
  return toHex(new Uint8Array(digest));
}

/** Native in Chrome of Obsidian 1.15, in Safari and in Android WebView. Node 24 does not have it. */
type NativeHex = Uint8Array & { toHex?: () => string };

export function toHex(bytes: Uint8Array): string {
  const native = (bytes as NativeHex).toHex;
  if (native) return native.call(bytes);
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export const ZERO_SHA = '0000000000000000000000000000000000000000';
