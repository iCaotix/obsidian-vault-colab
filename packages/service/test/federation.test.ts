import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { FederationAbout, FederationPing, FederationUser, PeerInfo, PeerInviteInfo } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapAdmin, createApp } from '../src/app.ts';
import { type Config, loadConfig } from '../src/config.ts';
import { Db, MIGRATIONS } from '../src/db.ts';
import { Directory } from '../src/federation/directory.ts';
import { serviceIdentity, signBytes, verifyBytes } from '../src/federation/identity.ts';
import { fetchPeer, peerUser, signRequest } from '../src/federation/sign.ts';
import { hashPassword, tokenHash } from '../src/security.ts';
import type { PeerRow } from '../src/store/rows.ts';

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

  it('keeps a remote user out of /login, and a remote mount out of the mount endpoints', async () => {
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
    // Listed from step 7 on, with the service that serves it; this one serves nothing of it.
    const me = (await (await app.request('/me', { headers: auth })).json()) as {
      vaults: { mounts: { kind: string; remote_mount_id: number }[] }[];
    };
    expect(me.vaults[0]!.mounts).toMatchObject([{ kind: 'remote', remote_mount_id: 7 }]);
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

describe('peering', () => {
  interface Service {
    name: string;
    db: Db;
    url: string;
    call: (method: string, path: string, body?: unknown) => Promise<Response>;
    close: () => Promise<void>;
  }
  const services: Service[] = [];

  /** A service on a real port, with its admin logged in: peering calls the other side back. */
  async function service(name: string, file = name): Promise<Service> {
    const db = new Db(join(root, `peering-${file}.sqlite`));
    let app: ReturnType<typeof createApp>['app'] | undefined;
    const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const s = serve({ fetch: (req) => app!.fetch(req), port: 0, hostname: '127.0.0.1' }, () => resolve(s));
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const own = { ...config, serverName: name, publicUrl: url, adminPassword: 'admin-password' };
    await bootstrapAdmin(db, own);
    app = createApp(db, own).app;
    const login = await app.request('/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password', device_name: 'test' }),
    });
    const { token } = (await login.json()) as { token: string };
    const s: Service = {
      name,
      db,
      url,
      call: async (method, path, body) =>
        app!.request(path, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      close: async () => {
        await new Promise((resolve) => server.close(resolve));
        db.close();
      },
    };
    services.push(s);
    return s;
  }

  afterAll(async () => {
    for (const s of services) await s.close();
  });

  const invite = async (s: Service) => {
    const res = await s.call('POST', '/admin/peers/invites');
    expect(res.status).toBe(201);
    return (await res.json()) as PeerInviteInfo;
  };
  const redeem = (s: Service, i: PeerInviteInfo) => s.call('POST', '/admin/peers', { url: i.url, code: i.code });
  const peers = async (s: Service) => (await (await s.call('GET', '/admin/peers')).json()) as PeerInfo[];
  const error = async (res: Response) => (await res.json()) as { error: string; message: string; name?: string };

  let marcels: Service;
  let jennys: Service;

  beforeAll(async () => {
    marcels = await service('marcels-server');
    jennys = await service('jennys-server');
  });

  it('pairs two services from an invite, each keeping the other’s name, URL and key', async () => {
    const i = await invite(marcels);
    expect(i).toMatchObject({ url: marcels.url, name: 'marcels-server' });
    const res = await redeem(jennys, i);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      name: 'marcels-server',
      url: marcels.url,
      state: 'active',
      plain_http: true,
    });
    expect(await peers(marcels)).toMatchObject([{ name: 'jennys-server', url: jennys.url, created_by: 'admin' }]);
    expect(await peers(jennys)).toMatchObject([{ name: 'marcels-server', url: marcels.url }]);
    // Each side's signed requests now pass at the other.
    const ids = (s: Service) => serviceIdentity(s.db, { ...config, serverName: s.name });
    const peerOf = (s: Service, name: string) =>
      s.db.get<PeerRow>("SELECT * FROM peers WHERE name = ? AND state = 'active'", name)!;
    expect(await fetchPeer(ids(jennys), peerOf(jennys, 'marcels-server'), 'GET', '/federation/v1/ping')).toEqual({
      name: 'marcels-server',
      peer: 'jennys-server',
    });
    expect(await fetchPeer(ids(marcels), peerOf(marcels, 'jennys-server'), 'GET', '/federation/v1/ping')).toEqual({
      name: 'jennys-server',
      peer: 'marcels-server',
    });
  });

  it('uses an invite once, and only before it expires', async () => {
    const i = await invite(marcels);
    const third = await service('third-server');
    expect((await redeem(third, i)).status).toBe(201);
    const fourth = await service('fourth-server');
    const again = await redeem(fourth, i);
    expect(again.status).toBe(403);
    expect((await error(again)).error).toBe('invalid_invite');
    const old = await invite(marcels);
    marcels.db.run("UPDATE peer_invites SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?", old.id);
    expect((await redeem(fourth, old)).status).toBe(403);
    const wrong = await redeem(fourth, { ...(await invite(marcels)), code: 'not-the-code' });
    expect(wrong.status).toBe(403);
  });

  it('refuses a name that clashes, on either side, saying which', async () => {
    // A second service also named jennys-server: marcels-server has a peer of that name.
    const twin = await service('jennys-server', 'twin');
    const res = await redeem(twin, await invite(marcels));
    expect(res.status).toBe(409);
    expect(await error(res)).toMatchObject({ error: 'name_clash', name: 'jennys-server' });
    // A service redeeming an invite from one with its own name.
    const own = await redeem(twin, await invite(jennys));
    expect(own.status).toBe(409);
    expect(await error(own)).toMatchObject({ error: 'name_clash', name: 'jennys-server' });
    // A service redeeming a second invite from a peer it has already.
    const twice = await redeem(jennys, await invite(marcels));
    expect(twice.status).toBe(409);
    expect(await error(twice)).toMatchObject({ error: 'name_clash', name: 'marcels-server' });
    expect((await peers(twin)).length).toBe(0);
  });

  it('refuses a peer URL with a path, or that is not http', async () => {
    for (const url of ['ftp://x', `${marcels.url}/sub`, 'not a url', `${marcels.url}/?a=1`]) {
      const res = await jennys.call('POST', '/admin/peers', { url, code: 'x' });
      expect(res.status, url).toBe(400);
    }
  });

  it('is for admins only', async () => {
    marcels.db.run(
      `INSERT INTO users (username, password_hash, author_name, author_email, created_at)
       VALUES ('marcel', ?, 'Marcel', 'm@x', ?)`,
      await hashPassword('marcel-password'),
      new Date().toISOString(),
    );
    const { app } = createApp(marcels.db, { ...config, serverName: 'marcels-server' });
    const login = await app.request('/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'marcel', password: 'marcel-password', device_name: 'test' }),
    });
    const { token } = (await login.json()) as { token: string };
    for (const [method, path] of [
      ['GET', '/admin/peers'],
      ['POST', '/admin/peers/invites'],
      ['DELETE', '/admin/peers/1'],
    ]) {
      const res = await app.request(path!, { method, headers: { authorization: `Bearer ${token}` } });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it('keeps the service name while there are peers', () => {
    expect(() => serviceIdentity(marcels.db, { ...config, serverName: 'renamed-server' })).toThrow(
      /VAULT_COLAB_SERVER_NAME.*know this service as marcels-server/,
    );
  });

  it('lists each side’s own active users to the other, and to its users as name@server', async () => {
    const at = new Date().toISOString();
    const jennysPeer = marcels.db.get<{ id: number }>("SELECT id FROM peers WHERE name = 'jennys-server'")!.id;
    marcels.db.run(
      `INSERT INTO users (username, password_hash, author_name, author_email, state, peer_id, created_at) VALUES
       ('bob@jennys-server', '!', 'Bob', 'b@x', 'active', ?, ?),
       ('gone', 'x', 'Gone', 'g@x', 'disabled', NULL, ?)`,
      jennysPeer,
      at,
      at,
    );
    const asJennys = { ...config, serverName: 'jennys-server' };
    const listed = await fetchPeer<FederationUser[]>(
      serviceIdentity(jennys.db, asJennys),
      { name: 'marcels-server', url: marcels.url },
      'GET',
      '/federation/v1/users',
    );
    expect(listed).toEqual([
      { username: 'admin', author_name: 'Admin', author_email: 'admin@users.noreply.localhost' },
      { username: 'marcel', author_name: 'Marcel', author_email: 'm@x' },
    ]);

    const res = await jennys.call('GET', '/peers/users');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      users: [
        { address: 'admin@marcels-server', author_name: 'Admin' },
        { address: 'marcel@marcels-server', author_name: 'Marcel' },
      ],
      unreachable: [],
    });

    // Fetched once a minute per peer.
    const f = { db: jennys.db, identity: serviceIdentity(jennys.db, asJennys), url: jennys.url, accessChanged() {} };
    const cached = new Directory(f);
    const addresses = async (d: Directory) => (await d.all()).users.map((u) => u.address);
    expect(await addresses(cached)).not.toContain('nina@marcels-server');
    marcels.db.run(
      "INSERT INTO users (username, password_hash, author_name, author_email, created_at) VALUES ('nina', 'x', 'Nina', 'n@x', ?)",
      at,
    );
    expect(await addresses(cached)).not.toContain('nina@marcels-server');
    expect(await addresses(new Directory(f, 0))).toContain('nina@marcels-server');

    // A remote user's session does not reach the directory of the owning service's peers.
    marcels.db.run(
      `INSERT INTO sessions (token_hash, user_id, device_name, created_at, last_used_at, expires_at)
       SELECT ?, id, 'phone', ?, ?, '2999-01-01T00:00:00.000Z' FROM users WHERE username = 'bob@jennys-server'`,
      tokenHash('bob-token'),
      at,
      at,
    );
    const { app } = createApp(marcels.db, { ...config, serverName: 'marcels-server' });
    const bob = await app.request('/peers/users', { headers: { authorization: 'Bearer bob-token' } });
    expect(bob.status).toBe(403);
  });

  it('ends on either side, for both, with every share, session and offer across it', async () => {
    const at = new Date().toISOString();
    const jennysPeer = marcels.db.get<{ id: number }>(
      "SELECT id FROM peers WHERE name = 'jennys-server' AND state = 'active'",
    )!.id;
    // On marcels-server: jenny, a remote user, with a share and a session.
    marcels.db.run(
      `INSERT INTO users (username, password_hash, author_name, author_email, peer_id, created_at)
       VALUES ('jenny@jennys-server', '!', 'Jenny', 'j@x', ?, ?)`,
      jennysPeer,
      at,
    );
    const jenny = marcels.db.get<{ id: number }>("SELECT id FROM users WHERE username = 'jenny@jennys-server'")!.id;
    const marcel = marcels.db.get<{ id: number }>("SELECT id FROM users WHERE username = 'marcel'")!.id;
    marcels.db.run("INSERT INTO repos (url, branch, auth_kind, created_at) VALUES ('/r.git', 'main', 'none', ?)", at);
    marcels.db.run(
      `INSERT INTO shares (repo_id, path, created_by, recipient_id, mode, state, created_at)
       SELECT id, 'Trip/', ?, ?, 'rw', 'active', ? FROM repos`,
      marcel,
      jenny,
      at,
    );
    marcels.db.run(
      `INSERT INTO sessions (token_hash, user_id, device_name, created_at, last_used_at, expires_at)
       VALUES ('h', ?, 'phone', ?, ?, '2999-01-01T00:00:00.000Z')`,
      jenny,
      at,
      at,
    );
    // On jennys-server: the offer of that share.
    const marcelsPeer = jennys.db.get<{ id: number }>(
      "SELECT id FROM peers WHERE name = 'marcels-server' AND state = 'active'",
    )!.id;
    jennys.db.run(
      `INSERT INTO remote_offers (peer_id, remote_share_id, recipient_id, shared_by, folder_name, mode, state, created_at)
       SELECT ?, 1, id, 'marcel@marcels-server', 'Trip', 'rw', 'active', ? FROM users WHERE username = 'admin'`,
      marcelsPeer,
      at,
    );

    const res = await jennys.call('DELETE', `/admin/peers/${marcelsPeer}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ peer_told: true });

    expect((await peers(jennys)).find((p) => p.name === 'marcels-server')).toMatchObject({ state: 'ended' });
    expect((await peers(marcels)).find((p) => p.name === 'jennys-server')).toMatchObject({ state: 'ended' });
    expect(marcels.db.get('SELECT state FROM shares')).toEqual({ state: 'revoked' });
    expect(marcels.db.get('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', jenny)).toEqual({ n: 0 });
    expect(marcels.db.get('SELECT state FROM users WHERE id = ?', jenny)).toEqual({ state: 'disabled' });
    expect(jennys.db.get('SELECT state FROM remote_offers')).toEqual({ state: 'revoked' });

    // Their requests no longer pass, and the name may change once no peer knows it.
    const id = serviceIdentity(jennys.db, { ...config, serverName: 'jennys-server' });
    await expect(
      fetchPeer(id, { name: 'marcels-server', url: marcels.url }, 'GET', '/federation/v1/ping'),
    ).rejects.toMatchObject({ extra: { peer_error: 'unknown_peer' } });
    expect(() => serviceIdentity(jennys.db, { ...config, serverName: 'jenny-renamed' })).not.toThrow();
  });

  it('ends here even when the peer cannot be told', async () => {
    const lonely = await service('lonely-server');
    const gone = await service('gone-server');
    expect((await redeem(lonely, await invite(gone))).status).toBe(201);
    await gone.close();
    services.splice(services.indexOf(gone), 1);
    expect(await (await lonely.call('GET', '/peers/users')).json()).toEqual({
      users: [],
      unreachable: ['gone-server'],
    });
    const [peer] = await peers(lonely);
    const res = await lonely.call('DELETE', `/admin/peers/${peer!.id}`);
    expect(await res.json()).toEqual({ peer_told: false });
    expect((await peers(lonely))[0]).toMatchObject({ state: 'ended' });
  });
});
