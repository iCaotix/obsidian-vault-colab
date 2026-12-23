import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type GcmDecrypt,
  newSnapshotKey,
  openSnapshot,
  SnapshotError,
  sealSnapshot,
  snapshotLink,
} from '../src/index.ts';

const html = '<!DOCTYPE html>\n<html><body><p>München → 東京 🗺️</p></body></html>\n';

describe('newSnapshotKey', () => {
  it('gives 256 random bits as base64url without padding', () => {
    const a = newSnapshotKey();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newSnapshotKey()).not.toBe(a);
  });
});

describe('snapshotLink', () => {
  it('puts the key after # and not in the path', () => {
    expect(snapshotLink('https://collab.example/', 'abc', 'k-y_')).toBe('https://collab.example/s/abc#k-y_');
  });
});

describe('sealSnapshot and openSnapshot', () => {
  it('give back the document', async () => {
    const key = newSnapshotKey();
    expect(await openSnapshot(await sealSnapshot(html, key), key)).toBe(html);
    expect(await openSnapshot(await sealSnapshot('', key), key)).toBe('');
  });

  it('compress the document', async () => {
    const big = `<style>${'.markdown-rendered p { margin: 0; }\n'.repeat(20_000)}</style>`;
    const key = newSnapshotKey();
    const sealed = await sealSnapshot(big, key);
    expect(sealed.byteLength).toBeLessThan(big.length / 50);
    expect(await openSnapshot(sealed, key)).toBe(big);
  });

  it('use a new IV for each seal', async () => {
    const key = newSnapshotKey();
    const a = await sealSnapshot(html, key);
    const b = await sealSnapshot(html, key);
    expect(a).not.toEqual(b);
  });

  it('give an error for each changed byte', async () => {
    const key = newSnapshotKey();
    const sealed = await sealSnapshot(html, key);
    for (let i = 0; i < sealed.byteLength; i++) {
      const changed = sealed.slice();
      changed[i]! ^= 0x01;
      await expect(openSnapshot(changed, key), `byte ${i}`).rejects.toThrow(SnapshotError);
    }
  });

  it('give an error for an incorrect key', async () => {
    const sealed = await sealSnapshot(html, newSnapshotKey());
    await expect(openSnapshot(sealed, newSnapshotKey())).rejects.toThrow('The key is incorrect');
  });

  it.each([
    ['empty', ''],
    ['too short', 'AAAA'],
    ['too long', `${newSnapshotKey()}AA`],
    ['not base64url', `${newSnapshotKey().slice(0, 42)}+`],
  ])('give an error for a key that is %s', async (_, key) => {
    await expect(sealSnapshot(html, key)).rejects.toThrow('The key is not valid');
  });

  it('give an error for a file that is not a snapshot, or that is cut', async () => {
    const key = newSnapshotKey();
    const sealed = await sealSnapshot(html, key);
    await expect(openSnapshot(new TextEncoder().encode(html), key)).rejects.toThrow('This is not a snapshot');
    await expect(openSnapshot(sealed.subarray(0, 32), key)).rejects.toThrow('This is not a snapshot');
    await expect(openSnapshot(sealed.subarray(0, sealed.byteLength - 1), key)).rejects.toThrow(SnapshotError);
  });

  it('give an error for an unknown format version', async () => {
    const key = newSnapshotKey();
    const sealed = await sealSnapshot(html, key);
    sealed[4] = 2;
    await expect(openSnapshot(sealed, key)).rejects.toThrow('unknown format version 2');
  });

  it('give an error for content that is encrypted correctly but is not gzip', async () => {
    // A user with bad intentions can make such a file.
    const key = newSnapshotKey();
    const raw = Uint8Array.from(atob(key.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
    const cryptoKey = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    const header = new TextEncoder().encode('VCSN\x01');
    const iv = new Uint8Array(12);
    const cipher = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: header },
      cryptoKey,
      new TextEncoder().encode(html),
    );
    const file = new Uint8Array([...header, ...iv, ...new Uint8Array(cipher)]);
    await expect(openSnapshot(file, key)).rejects.toThrow('The content of the snapshot is not valid');
  });
});

describe('openSnapshot without WebCrypto', () => {
  // As in a browser on plain HTTP: crypto has getRandomValues, but no subtle.
  const { subtle } = crypto;
  const withoutSubtle = () => vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const viaSaved: GcmDecrypt = async (key, iv, additionalData, data) => {
    const k = await subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']);
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, k, data));
  };
  afterEach(() => vi.unstubAllGlobals());

  it('uses the fallback', async () => {
    const key = newSnapshotKey();
    const sealed = await sealSnapshot(html, key);
    withoutSubtle();
    const fallback = vi.fn(viaSaved);
    expect(await openSnapshot(sealed, key, fallback)).toBe(html);
    expect(fallback).toHaveBeenCalledOnce();
  });

  it('gives SnapshotError if the fallback refuses the key', async () => {
    const sealed = await sealSnapshot(html, newSnapshotKey());
    withoutSubtle();
    await expect(openSnapshot(sealed, newSnapshotKey(), viaSaved)).rejects.toBeInstanceOf(SnapshotError);
  });

  it('gives a different error without a fallback, because the key can be correct', async () => {
    const key = newSnapshotKey();
    const sealed = await sealSnapshot(html, key);
    withoutSubtle();
    const error = await openSnapshot(sealed, key).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SnapshotError);
  });
});
