import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FederationAbout } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { type Config, loadConfig } from '../src/config.ts';
import { Db, MIGRATIONS } from '../src/db.ts';
import { serviceIdentity, signBytes, verifyBytes } from '../src/federation/identity.ts';
import { hashPassword } from '../src/security.ts';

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

describe('schema version 8', () => {
  const at = '2026-12-08T00:00:00.000Z';

  it('rebuilds mounts for the kind remote, keeping every row and the id counter', () => {
    const file = join(root, 'migrate.sqlite');
    const old = new Db(file, 7);
    old.run(
      "INSERT INTO users (username, password_hash, author_name, author_email, created_at) VALUES ('marcel', 'x', 'M', 'm@x', ?)",
      at,
    );
    old.run("INSERT INTO vaults (user_id, name) SELECT id, 'Notes' FROM users");
    old.run("INSERT INTO repos (url, branch, auth_kind, created_at) VALUES ('/r.git', 'main', 'none', ?)", at);
    old.run("INSERT INTO mounts (vault_id, kind, repo_id) SELECT v.id, 'root', r.id FROM vaults v, repos r");
    const kept = old.get<{ id: number }>('SELECT id FROM mounts')!.id;
    // A newer mount, deleted again: its id must not come back.
    old.run("INSERT INTO vaults (user_id, name) SELECT id, 'Other' FROM users");
    old.run(
      "INSERT INTO mounts (vault_id, kind, repo_id) SELECT v.id, 'root', r.id FROM vaults v, repos r WHERE v.name = 'Other'",
    );
    const deleted = old.get<{ id: number }>('SELECT MAX(id) AS id FROM mounts')!.id;
    old.run('DELETE FROM mounts WHERE id = ?', deleted);
    old.close();

    const db = new Db(file);
    expect(db.get('PRAGMA user_version')).toEqual({ user_version: MIGRATIONS.length });
    expect(db.all('SELECT id, kind FROM mounts')).toEqual([{ id: kept, kind: 'root' }]);
    db.run(
      "INSERT INTO mounts (vault_id, kind, repo_id) SELECT v.id, 'root', r.id FROM vaults v, repos r WHERE v.name = 'Other'",
    );
    expect(db.get<{ id: number }>('SELECT MAX(id) AS id FROM mounts')!.id).toBeGreaterThan(deleted);

    // A remote mount needs its offer and the owning service's mount id.
    const vault = db.get<{ id: number }>("SELECT id FROM vaults WHERE name = 'Notes'")!.id;
    expect(() =>
      db.run("INSERT INTO mounts (vault_id, kind, name, remote_mount_id) VALUES (?, 'remote', 'Trip', 7)", vault),
    ).toThrow(/CHECK/);
    db.run("INSERT INTO peers (name, url, public_key, created_at) VALUES ('jennys-server', 'http://j', 'k', ?)", at);
    db.run(
      `INSERT INTO remote_offers (peer_id, remote_share_id, recipient_id, shared_by, folder_name, mode, state, created_at)
       SELECT p.id, 3, u.id, 'jenny@jennys-server', 'Trip', 'rw', 'active', ? FROM peers p, users u`,
      at,
    );
    db.run(
      "INSERT INTO mounts (vault_id, kind, offer_id, remote_mount_id, name) SELECT ?, 'remote', id, 7, 'Trip' FROM remote_offers",
      vault,
    );
    // Its name is a top-level folder of the vault like a share mount's.
    expect(() =>
      db.run(
        "INSERT INTO mounts (vault_id, kind, offer_id, remote_mount_id, name) SELECT ?, 'remote', id, 8, 'trip' FROM remote_offers",
        vault,
      ),
    ).toThrow(/UNIQUE/);
    // Only one active peer per name.
    expect(() =>
      db.run("INSERT INTO peers (name, url, public_key, created_at) VALUES ('Jennys-Server', 'http://k', 'k', ?)", at),
    ).toThrow(/UNIQUE/);
    db.close();
  });

  it('keeps a remote user out of /login, and a remote mount out of /me and the mount endpoints', async () => {
    const db = new Db(join(root, 'remote.sqlite'));
    const { app } = createApp(db, config);
    db.run(
      `INSERT INTO users (username, password_hash, author_name, author_email, created_at)
       VALUES ('marcel', ?, 'Marcel', 'm@x', ?)`,
      await hashPassword('marcel-password'),
      at,
    );
    db.run("INSERT INTO peers (name, url, public_key, created_at) VALUES ('jennys-server', 'http://j', 'k', ?)", at);
    db.run(
      `INSERT INTO users (username, password_hash, author_name, author_email, peer_id, created_at)
       SELECT 'jenny@jennys-server', '!', 'Jenny', 'j@x', id, ? FROM peers`,
      at,
    );
    const login = (username: string, password: string) =>
      app.request('/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password, device_name: 'test' }),
      });
    for (const password of ['!', '', 'anything'])
      expect((await login('jenny@jennys-server', password)).status).toBe(401);

    const { token } = (await (await login('marcel', 'marcel-password')).json()) as { token: string };
    const auth = { authorization: `Bearer ${token}` };
    db.run("INSERT INTO vaults (user_id, name) SELECT id, 'Notes' FROM users WHERE username = 'marcel'");
    db.run(
      `INSERT INTO remote_offers (peer_id, remote_share_id, recipient_id, shared_by, folder_name, mode, state, created_at)
       SELECT p.id, 3, u.id, 'jenny@jennys-server', 'Trip', 'rw', 'active', ? FROM peers p, users u WHERE u.username = 'marcel'`,
      at,
    );
    db.run(
      "INSERT INTO mounts (vault_id, kind, offer_id, remote_mount_id, name) SELECT v.id, 'remote', o.id, 7, 'Trip' FROM vaults v, remote_offers o",
    );
    const mount = db.get<{ id: number }>("SELECT id FROM mounts WHERE kind = 'remote'")!.id;
    const me = (await (await app.request('/me', { headers: auth })).json()) as { vaults: { mounts: unknown[] }[] };
    expect(me.vaults[0]!.mounts).toEqual([]);
    expect((await app.request(`/mounts/${mount}/tree`, { headers: auth })).status).toBe(404);
    db.close();
  });
});
