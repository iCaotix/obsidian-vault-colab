import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FederationAbout } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { type Config, loadConfig } from '../src/config.ts';
import { Db } from '../src/db.ts';
import { serviceIdentity, signBytes, verifyBytes } from '../src/federation/identity.ts';

// Federation, step 1 (docs/federation-plan.md): the service's name and key.

let root: string;
let config: Config;

const env = (extra: Record<string, string>) => ({
  VAULT_COLAB_MASTER_KEY: Buffer.alloc(32, 1).toString('base64'),
  ...extra,
});

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-federation-'));
  config = {
    ...loadConfig(env({ VAULT_COLAB_DATA_DIR: root, VAULT_COLAB_SERVER_NAME: 'jennys-server' })),
    accessLog: false,
  };
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('the service name', () => {
  it('is VAULT_COLAB_SERVER_NAME, or else the public host, in lower case', () => {
    expect(loadConfig(env({ VAULT_COLAB_SERVER_NAME: 'Jennys-Server' })).serverName).toBe('jennys-server');
    expect(loadConfig(env({ VAULT_COLAB_PUBLIC_HOST: 'notes.icaotix.de' })).serverName).toBe('notes.icaotix.de');
    expect(loadConfig(env({})).serverName).toBe('localhost');
  });

  it('is refused when it is not letters, digits, dots and dashes', () => {
    for (const bad of ['jenny server', 'jenny@home', '-jenny', 'jenny.', 'jennys_server', '']) {
      expect(() => loadConfig(env({ VAULT_COLAB_SERVER_NAME: bad })), bad).toThrow(/VAULT_COLAB_SERVER_NAME/);
    }
  });
});

describe('the service key', () => {
  it('is made once and kept, with the private key encrypted at rest', () => {
    const db = new Db(join(root, 'key.sqlite'));
    const first = serviceIdentity(db, config);
    const again = serviceIdentity(db, config);
    expect(again.publicKey).toBe(first.publicKey);
    expect(Buffer.from(first.publicKey, 'base64url')).toHaveLength(32);
    const row = db.get<{ private_enc: Uint8Array }>('SELECT private_enc FROM service_key')!;
    const der = first.privateKey.export({ format: 'der', type: 'pkcs8' });
    expect(Buffer.from(row.private_enc).includes(der.subarray(-32))).toBe(false);
    db.close();
  });

  it('signs what its public key verifies, and nothing else', () => {
    const db = new Db(join(root, 'sign.sqlite'));
    const me = serviceIdentity(db, config);
    const other = serviceIdentity(new Db(join(root, 'other.sqlite')), config);
    const data = new TextEncoder().encode('POST\n/federation/v1/offers\n1796763000\nabc');
    const signature = signBytes(me, data);
    expect(verifyBytes(me.publicKey, data, signature)).toBe(true);
    expect(
      verifyBytes(me.publicKey, new TextEncoder().encode('POST\n/federation/v1/offers\n1796763001\nabc'), signature),
    ).toBe(false);
    expect(verifyBytes(other.publicKey, data, signature)).toBe(false);
    expect(verifyBytes('not a key', data, signature)).toBe(false);
    db.close();
  });
});

describe('GET /federation/v1/about', () => {
  it('tells anyone the name and public key, with no session', async () => {
    const db = new Db(join(root, 'about.sqlite'));
    const { app } = createApp(db, config);
    const res = await app.request('/federation/v1/about');
    expect(res.status).toBe(200);
    const about = (await res.json()) as FederationAbout;
    expect(about).toEqual({ name: 'jennys-server', public_key: serviceIdentity(db, config).publicKey, version: 1 });
    db.close();
  });
});
