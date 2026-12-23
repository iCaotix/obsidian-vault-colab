import { gcm } from '@noble/ciphers/aes.js';
import { type GcmDecrypt, newSnapshotKey, openSnapshot, SnapshotError, sealSnapshot } from '@vault-collab/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The viewer decrypts with @noble/ciphers on plain HTTP, where a browser has no
// WebCrypto. The device seals with WebCrypto. The two must agree.

const decryptInScript: GcmDecrypt = (key, iv, additionalData, data) => gcm(key, iv, additionalData).decrypt(data);
const html = '<!DOCTYPE html>\n<html><body><p>München → 東京 🗺️</p></body></html>\n';

describe('the viewer on plain HTTP', () => {
  const withoutSubtle = () => vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  afterEach(() => vi.unstubAllGlobals());

  it('opens a page that WebCrypto sealed', async () => {
    const key = newSnapshotKey();
    const big = `<style>${'.markdown-rendered p { margin: 0; }\n'.repeat(20_000)}</style>${html}`;
    const sealed = await sealSnapshot(big, key);
    withoutSubtle();
    expect(await openSnapshot(sealed, key, decryptInScript)).toBe(big);
  });

  it('refuses an incorrect key and each changed byte', async () => {
    const key = newSnapshotKey();
    const sealed = await sealSnapshot(html, key);
    withoutSubtle();
    await expect(openSnapshot(sealed, newSnapshotKey(), decryptInScript)).rejects.toBeInstanceOf(SnapshotError);
    for (let i = 0; i < sealed.byteLength; i++) {
      const changed = sealed.slice();
      changed[i]! ^= 1;
      await expect(openSnapshot(changed, key, decryptInScript)).rejects.toBeInstanceOf(SnapshotError);
    }
  });
});
