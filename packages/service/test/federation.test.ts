import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { FederationAbout, FederationPing } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { type Config, loadConfig } from '../src/config.ts';
import { Db, MIGRATIONS } from '../src/db.ts';
import { serviceIdentity, signBytes, verifyBytes } from '../src/federation/identity.ts';
import { fetchPeer, type PeerRow, peerUser, signRequest } from '../src/federation/sign.ts';
import { hashPassword } from '../src/security.ts';

// Federation (docs/federation-plan.md): the service's name and key, the
// tables, and signed requests between services.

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

describe('signed requests', () => {
  const at = '2026-12-09T00:00:00.000Z';
  const encode = (text: string) => new TextEncoder().encode(text);
  let db: Db;
  let app: ReturnType<typeof createApp>['app'];
  let marcels: ReturnType<typeof serviceIdentity>;
  let stranger: ReturnType<typeof serviceIdentity>;
  let peer: PeerRow;

  beforeAll(() => {
    db = new Db(join(root, 'signed.sqlite'));
    ({ app } = createApp(db, config));
    const marcelsConfig = { ...config, serverName: 'marcels-server' };
    marcels = serviceIdentity(new Db(join(root, 'marcels.sqlite')), marcelsConfig);
    stranger = serviceIdentity(new Db(join(root, 'stranger.sqlite')), marcelsConfig);
    db.run(
      "INSERT INTO peers (name, url, public_key, created_at) VALUES ('marcels-server', 'http://m', ?, ?)",
      marcels.publicKey,
      at,
    );
    peer = db.get<PeerRow>("SELECT * FROM peers WHERE name = 'marcels-server'")!;
  });

  afterAll(() => db.close());

  const send = (path: string, init: { method?: string; body?: string; headers?: Record<string, string> }) =>
    app.request(path, {
      method: init.method ?? 'GET',
      headers: { ...(init.body === undefined ? {} : { 'content-type': 'application/json' }), ...init.headers },
      body: init.body,
    });
  const signed = (method: string, path: string, body = '', created?: number) =>
    signRequest(marcels, method, path, encode(body), created);
  const error = async (res: Response) => ((await res.json()) as { error: string }).error;

  it('pass with the peer’s key, and tell each side the other’s name', async () => {
    const res = await send('/federation/v1/ping', { headers: signed('GET', '/federation/v1/ping') });
    expect(res.status).toBe(200);
    expect((await res.json()) as FederationPing).toEqual({ name: 'jennys-server', peer: 'marcels-server' });
    // With a body, and to a path nothing answers: past the check, so 404.
    const body = JSON.stringify({ hello: 'jenny' });
    const posted = await send('/federation/v1/nothing?x=1', {
      method: 'POST',
      body,
      headers: signed('POST', '/federation/v1/nothing?x=1', body),
    });
    expect(posted.status).toBe(404);
  });

  it('are refused unsigned', async () => {
    const res = await send('/federation/v1/ping', {});
    expect(res.status).toBe(401);
    expect(await error(res)).toBe('unsigned');
  });

  it('are refused when the body, method, path or query changed', async () => {
    const body = JSON.stringify({ state: 'revoked' });
    const headers = signed('POST', '/federation/v1/nothing?x=1', body);
    for (const [method, path, sent] of [
      ['POST', '/federation/v1/nothing?x=1', JSON.stringify({ state: 'active' })],
      ['PUT', '/federation/v1/nothing?x=1', body],
      ['POST', '/federation/v1/other?x=1', body],
      ['POST', '/federation/v1/nothing?x=2', body],
    ] as const) {
      const res = await send(path, { method, body: sent, headers });
      expect(res.status, `${method} ${path} ${sent}`).toBe(401);
      expect(await error(res)).toBe('bad_signature');
    }
  });

  it('are refused when signed with another key under the peer’s name', async () => {
    const headers = signRequest(stranger, 'GET', '/federation/v1/ping', encode(''));
    const res = await send('/federation/v1/ping', { headers });
    expect(res.status).toBe(401);
    expect(await error(res)).toBe('bad_signature');
  });

  it('are refused from a name with no peering', async () => {
    const headers = { ...signed('GET', '/federation/v1/ping'), 'vault-colab-peer': 'someone-else' };
    const res = await send('/federation/v1/ping', { headers });
    expect(res.status).toBe(401);
    expect(await error(res)).toBe('unknown_peer');
  });

  it('are refused more than five minutes away from this service’s clock', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    for (const created of [nowSeconds - 310, nowSeconds + 310]) {
      const res = await send('/federation/v1/ping', { headers: signed('GET', '/federation/v1/ping', '', created) });
      expect(res.status).toBe(401);
      expect(await error(res)).toBe('stale_request');
    }
    const close = await send('/federation/v1/ping', {
      headers: signed('GET', '/federation/v1/ping', '', nowSeconds - 200),
    });
    expect(close.status).toBe(200);
  });

  it('are refused once the peering ended', async () => {
    const other = serviceIdentity(new Db(join(root, 'ended.sqlite')), { ...config, serverName: 'ended-server' });
    db.run(
      "INSERT INTO peers (name, url, public_key, state, created_at, ended_at) VALUES ('ended-server', 'http://e', ?, 'ended', ?, ?)",
      other.publicKey,
      at,
      at,
    );
    const res = await send('/federation/v1/ping', {
      headers: signRequest(other, 'GET', '/federation/v1/ping', encode('')),
    });
    expect(res.status).toBe(401);
    expect(await error(res)).toBe('unknown_peer');
  });

  it('act only for the peer’s own users', () => {
    db.run("INSERT INTO peers (name, url, public_key, created_at) VALUES ('third-server', 'http://t', 'k', ?)", at);
    const third = db.get<{ id: number }>("SELECT id FROM peers WHERE name = 'third-server'")!.id;
    db.run(
      `INSERT INTO users (username, password_hash, author_name, author_email, peer_id, created_at) VALUES
       ('jenny', 'x', 'Jenny here', 'j@here', NULL, ?),
       ('jenny@third-server', '!', 'Jenny there', 'j@there', ?, ?),
       ('jenny@marcels-server', '!', 'Jenny', 'j@m', ?, ?)`,
      at,
      third,
      at,
      peer.id,
      at,
    );
    expect(peerUser(db, peer, 'jenny')?.username).toBe('jenny@marcels-server');
    for (const name of ['jenny@marcels-server', 'jenny@third-server', 'bob', '', 'jenny@']) {
      expect(peerUser(db, peer, name), name).toBeUndefined();
    }
  });
});

describe('fetchPeer', () => {
  it('signs and sends to a peer, and answers its JSON or its refusal', async () => {
    const db = new Db(join(root, 'fetch.sqlite'));
    const { app } = createApp(db, config);
    const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
    });
    const marcels = serviceIdentity(new Db(join(root, 'fetch-marcels.sqlite')), {
      ...config,
      serverName: 'marcels-server',
    });
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const jennys = { name: 'jennys-server', url };
      // Before the peering, the peer refuses.
      await expect(fetchPeer(marcels, jennys, 'GET', '/federation/v1/ping')).rejects.toMatchObject({
        status: 502,
        code: 'peer_error',
        extra: { peer_status: 401, peer_error: 'unknown_peer' },
      });
      db.run(
        "INSERT INTO peers (name, url, public_key, created_at) VALUES ('marcels-server', 'http://m', ?, ?)",
        marcels.publicKey,
        new Date().toISOString(),
      );
      expect(await fetchPeer<FederationPing>(marcels, jennys, 'GET', '/federation/v1/ping')).toEqual({
        name: 'jennys-server',
        peer: 'marcels-server',
      });
      await expect(fetchPeer(marcels, jennys, 'POST', '/federation/v1/nothing', { a: 1 })).rejects.toMatchObject({
        extra: { peer_status: 404 },
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
      db.close();
    }
    await expect(
      fetchPeer(marcels, { name: 'gone', url: 'http://127.0.0.1:9' }, 'GET', '/federation/v1/ping'),
    ).rejects.toMatchObject({ status: 502, code: 'peer_unreachable' });
  });
});
