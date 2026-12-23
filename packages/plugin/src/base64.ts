/** Not all runtimes have this method. */
type NativeBase64 = Uint8Array & { toBase64?: () => string };

/** Base64 without Buffer, which Obsidian mobile does not have. */
export function toBase64(bytes: Uint8Array): string {
  const native = (bytes as NativeBase64).toBase64;
  if (native) return native.call(bytes);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
