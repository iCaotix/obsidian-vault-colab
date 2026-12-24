import type {
  FederationSession,
  HeadsResponse,
  MeResponse,
  MountInfo,
  OwnedShareInfo,
  PeerAssertion,
  SaveResponse,
  TreeResponse,
} from '@vault-collab/shared';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { serviceIdentity, signBytes } from '../src/federation/identity.ts';
import { retrySessionEnds } from '../src/federation/sessions.ts';
import { git } from '../src/git/exec.ts';
import { type Answer, b64, federated, peer, type Service, useService } from './service.ts';

// Marcel is on marcels-server and shares folders with Jenny, who is on
// jennys-server.

const marcels = useService(federated('marcels-server', ['marcel']));
const jennys = useService(federated('jennys-server', ['jenny']));
let marcelRemote: string;
let repoId: number;
let jennyVault: number;

const meOf = (s: Service, who: string) => s.ok<MeResponse>(who, 'GET', '/me');
const error = (res: Answer<unknown>) => (res.json as { error: string }).error;

beforeAll(async () => {
  await peer(marcels, jennys);
  const m = await marcels.vaultWithRepo('marcel', 'Marcel');
  marcelRemote = m.remote;
  repoId = m.repo.id;
  await marcels.ok('marcel', 'POST', `/mounts/${m.mount}/changes`, {
    changes: [
      { op: 'create', path: 'Projects/Trip/Packing.md', content: b64('- tent\n') },
      { op: 'create', path: 'Projects/Garden/Seeds.md', content: b64('- beans\n') },
      { op: 'create', path: 'Projects/Books/List.md', content: b64('- Dune\n') },
    ],
  });
  await marcels.save('marcel', m.mount);
  const j = await jennys.vaultWithRepo('jenny', 'Jenny');
  jennyVault = j.vault.id;
  await jennys.ok('jenny', 'POST', `/mounts/${j.mount}/changes`, {
    changes: [{ op: 'create', path: 'Garden/Own.md', content: b64('mine\n') }],
  });
});

const share = (path: string, recipient: string, mode = 'rw') =>
  marcels.call('marcel', 'POST', '/shares', { repo_id: repoId, path, recipient, mode });

describe('the offer of a share to a user of a peer', () => {
  let shareId: number;

  it('makes a remote user for her here, and lists the offer at her service', async () => {
    const res = await share('Projects/Trip', 'jenny@jennys-server');
    expect(res.status).toBe(201);
    const info = res.json as OwnedShareInfo;
    shareId = info.id;
    expect(info).toMatchObject({ recipient: 'jenny@jennys-server', state: 'offered' });

    const row = marcels.db.get<{ id: number; author_name: string; author_email: string; password_hash: string }>(
      "SELECT * FROM users WHERE username = 'jenny@jennys-server'",
    )!;
    expect(row).toMatchObject({
      author_name: 'Jenny',
      author_email: 'jenny@users.noreply.jennys-server.example',
      password_hash: '!',
    });
    expect(marcels.db.get('SELECT COUNT(*) AS n FROM vaults WHERE user_id = ?', row.id)).toEqual({ n: 1 });

    const me = await meOf(jennys, 'jenny');
    expect(me.shares_offered).toEqual([]);
    expect(me.remote_offers).toEqual([
      {
        id: expect.any(Number),
        shared_by: 'marcel@marcels-server',
        folder_name: 'Trip',
        mode: 'rw',
        state: 'offered',
        service: { id: expect.any(Number), name: 'marcels-server', url: marcels.url },
      },
    ]);
  });

  it('rejects a user or a service that is not in the directory', async () => {
    for (const recipient of ['nobody@jennys-server', 'jenny@elsewhere']) {
      const res = await share('Projects/Garden', recipient);
      expect(res.status, recipient).toBe(404);
    }
    expect((await share('Projects/Garden', 'jenny@')).status).toBe(400);
    expect(marcels.db.get("SELECT COUNT(*) AS n FROM users WHERE username LIKE 'nobody%'")).toEqual({ n: 0 });
  });

  it('sends a change of the mode to her service', async () => {
    await marcels.ok('marcel', 'PATCH', `/shares/${shareId}`, { mode: 'ro' });
    expect((await meOf(jennys, 'jenny')).remote_offers![0]!.mode).toBe('ro');
    await marcels.ok('marcel', 'PATCH', `/shares/${shareId}`, { mode: 'rw' });
    expect((await meOf(jennys, 'jenny')).remote_offers![0]!.mode).toBe('rw');
  });
});

describe('the addition of a share from a peer to a vault', () => {
  let offerId: number;
  let mount: MountInfo;

  it('mounts it at the service that owns it, in her hidden vault, and at the home service as a remote mount', async () => {
    offerId = (await meOf(jennys, 'jenny')).remote_offers![0]!.id;
    const res = await jennys.call('jenny', 'POST', `/offers/${offerId}/mounts`, { vault_id: jennyVault, name: 'Trip' });
    expect(res.status).toBe(201);
    mount = res.json as MountInfo;
    expect(mount).toMatchObject({
      kind: 'remote',
      name: 'Trip',
      mode: 'rw',
      shared_by: 'marcel@marcels-server',
      state: 'active',
      service: { name: 'marcels-server', url: marcels.url },
      offer_id: offerId,
    });
    const there = marcels.db.get<{ id: number; state: string; user: string }>(
      `SELECT m.id, s.state, u.username AS user FROM mounts m JOIN shares s ON s.id = m.share_id
       JOIN vaults v ON v.id = m.vault_id JOIN users u ON u.id = v.user_id WHERE m.id = ?`,
      mount.remote_mount_id!,
    );
    expect(there).toEqual({ id: mount.remote_mount_id, state: 'active', user: 'jenny@jennys-server' });

    const me = await meOf(jennys, 'jenny');
    expect(me.vaults.find((v) => v.id === jennyVault)!.mounts.find((m) => m.kind === 'remote')).toEqual(mount);
    expect(me.remote_offers![0]!.state).toBe('active');
  });

  it('gives no data from it at the home service, because the files are at the service that owns it', async () => {
    expect((await jennys.call('jenny', 'GET', `/mounts/${mount.id}/tree`)).status).toBe(404);
  });

  it('rejects a second mount in one vault, and a name that the vault already has', async () => {
    const twice = await jennys.call('jenny', 'POST', `/offers/${offerId}/mounts`, {
      vault_id: jennyVault,
      name: 'Trip2',
    });
    expect(twice.status).toBe(409);
    expect(error(twice)).toBe('already_mounted');

    expect((await share('Projects/Garden', 'jenny@jennys-server')).status).toBe(201);
    const garden = (await meOf(jennys, 'jenny')).remote_offers!.find((o) => o.folder_name === 'Garden')!;
    // Her repo already has a folder Garden.
    const clash = await jennys.call('jenny', 'POST', `/offers/${garden.id}/mounts`, {
      vault_id: jennyVault,
      name: 'Garden',
    });
    expect(clash.status).toBe(409);
    expect(error(clash)).toBe('name_clash');
    const named = await jennys.call('jenny', 'POST', `/offers/${garden.id}/mounts`, {
      vault_id: jennyVault,
      name: 'Marcels Garden',
    });
    expect(named.status).toBe(201);
  });

  it('can be renamed only at the home service', async () => {
    await jennys.ok('jenny', 'PATCH', `/mounts/${mount.id}`, { name: 'Our trip' });
    const me = await meOf(jennys, 'jenny');
    expect(me.vaults[0]!.mounts.find((m) => m.id === mount.id)!.name).toBe('Our trip');
  });

  it('ends at the home service when the owner stops the share', async () => {
    const garden = marcels.db.get<{ id: number }>("SELECT id FROM shares WHERE path = 'Projects/Garden/'")!.id;
    await marcels.ok('marcel', 'DELETE', `/shares/${garden}`);
    const me = await meOf(jennys, 'jenny');
    expect(me.remote_offers!.map((o) => o.folder_name)).toEqual(['Trip']);
    expect(me.vaults[0]!.mounts.find((m) => m.name === 'Marcels Garden')!.state).toBe('revoked');
  });

  it('ends at the service that owns it when she leaves it', async () => {
    expect((await share('Projects/Books', 'jenny@jennys-server')).status).toBe(201);
    const books = (await meOf(jennys, 'jenny')).remote_offers!.find((o) => o.folder_name === 'Books')!;
    expect(await jennys.ok('jenny', 'DELETE', `/offers/${books.id}`)).toEqual({ owner_told: true });
    expect(marcels.db.get("SELECT state FROM shares WHERE path = 'Projects/Books/'")).toEqual({ state: 'revoked' });
    expect((await meOf(jennys, 'jenny')).remote_offers!.map((o) => o.folder_name)).toEqual(['Trip']);
    // This is permanent. She cannot add it now.
    const late = await jennys.call('jenny', 'POST', `/offers/${books.id}/mounts`, {
      vault_id: jennyVault,
      name: 'Books',
    });
    expect(late.status).toBe(404);
  });

  it('cannot be added after the owner ended it, also when her service did not get the message', async () => {
    expect((await share('Projects/Books', 'jenny@jennys-server')).status).toBe(201);
    const books = (await meOf(jennys, 'jenny')).remote_offers!.find((o) => o.folder_name === 'Books')!;
    marcels.db.run("UPDATE shares SET state = 'revoked' WHERE path = 'Projects/Books/' AND state = 'offered'");
    const res = await jennys.call('jenny', 'POST', `/offers/${books.id}/mounts`, {
      vault_id: jennyVault,
      name: 'Books',
    });
    expect(res.status).toBe(410);
    expect((await meOf(jennys, 'jenny')).remote_offers!.map((o) => o.folder_name)).toEqual(['Trip']);
  });
});

describe('sessions for remote users', () => {
  let marcelsPeer: number;
  let mount: MountInfo;

  const assertion = async (who = 'jenny', peerId = marcelsPeer) =>
    (await jennys.ok<PeerAssertion>(who, 'POST', `/peers/${peerId}/assertion`)).assertion;
  const session = (a: string) =>
    marcels.call(null, 'POST', '/federation/v1/session', { assertion: a, device_name: 'Jenny’s phone' });

  beforeAll(async () => {
    const me = await meOf(jennys, 'jenny');
    mount = me.vaults[0]!.mounts.find((m) => m.kind === 'remote' && m.state === 'active' && m.shared_by)!;
    marcelsPeer = mount.service!.id;
  });

  it('exchange an assertion from the home service for a session of the remote user', async () => {
    const res = await session(await assertion());
    expect(res.status).toBe(201);
    const s = res.json as FederationSession;
    expect(s).toMatchObject({ username: 'jenny@jennys-server', vault_id: expect.any(Number) });
    // Her session at the service that owns the share, with her name there.
    marcels.tokens.jenny = s.token;
    const me = await meOf(marcels, 'jenny');
    expect(me.user.username).toBe('jenny@jennys-server');
    expect(me.vaults.map((v) => v.id)).toEqual([s.vault_id]);
    expect(me.vaults[0]!.mounts.find((m) => m.id === mount.remote_mount_id)).toMatchObject({
      kind: 'share',
      state: 'active',
      shared_by: 'marcel',
    });
  });

  it('sync, save and edit live in the shared folder, with her name on the commit', async () => {
    const tree = await marcels.ok<TreeResponse>('jenny', 'GET', `/mounts/${mount.remote_mount_id}/tree`);
    expect(tree.files.map((f) => f.path)).toEqual(['Packing.md']);
    await marcels.ok('jenny', 'POST', `/mounts/${mount.remote_mount_id}/changes`, {
      changes: [{ op: 'create', path: 'Route.md', content: b64('north\n') }],
    });
    const me = await meOf(marcels, 'jenny');
    expect(
      (await marcels.ok<HeadsResponse>('jenny', 'GET', `/vaults/${me.vaults[0]!.id}/heads`)).mounts[0]!.unsaved,
    ).toBe(1);
    expect((await marcels.ok<SaveResponse>('jenny', 'POST', `/mounts/${mount.remote_mount_id}/save`)).saved).toBe(1);
    const author = (await git(['log', '-1', '--format=%an <%ae>', 'main'], { cwd: marcelRemote })).stdout;
    expect(author.toString().trim()).toBe('Jenny <jenny@users.noreply.jennys-server.example>');
    const live = await marcels.call('jenny', 'POST', `/mounts/${mount.remote_mount_id}/live`, { path: 'Route.md' });
    expect(live.status).toBe(200);
  });

  it('have no access to other data at the service that owns the share', async () => {
    for (const [method, path, body] of [
      ['POST', '/vaults', { name: 'Mine' }],
      ['POST', '/repos', { url: '/x.git', auth_kind: 'none' }],
      ['POST', '/shares', { repo_id: repoId, path: 'Projects', recipient: 'marcel', mode: 'rw' }],
      ['DELETE', `/shares/1`],
      ['GET', '/users'],
      ['GET', '/peers/users'],
      ['POST', `/peers/1/assertion`],
      ['GET', '/admin/users'],
      ['PATCH', '/me', { author_name: 'Mallory' }],
      ['GET', `/mounts/${mount.remote_mount_id! + 1000}/tree`],
    ] as const) {
      const res = await marcels.call('jenny', method, path, body);
      expect([403, 404], `${method} ${path}`).toContain(res.status);
    }
    expect((await marcels.call('jenny', 'POST', '/vaults', { name: 'Mine' })).status).toBe(403);
  });

  it('reject an assertion that is used, expired, changed, or for a different service', async () => {
    const once = await assertion();
    expect((await session(once)).status).toBe(201);
    const again = await session(once);
    expect(again.status).toBe(401);
    expect(error(again)).toBe('bad_assertion');

    jennys.db.run(
      "INSERT INTO peers (name, url, public_key, created_at) VALUES ('other-server', 'http://o', 'k', ?)",
      new Date().toISOString(),
    );
    const other = jennys.db.get<{ id: number }>("SELECT id FROM peers WHERE name = 'other-server'")!.id;
    expect((await session(await assertion('jenny', other))).status).toBe(401);

    const home = serviceIdentity(jennys.db, jennys.config);
    const signed = (claims: object) => {
      const payload = Buffer.from(JSON.stringify(claims));
      return `${payload.toString('base64url')}.${signBytes(home, payload)}`;
    };
    const t = Math.floor(Date.now() / 1000);
    const claims = { iss: 'jennys-server', aud: 'marcels-server', sub: 'jenny', jti: 'x1' };
    expect((await session(signed({ ...claims, iat: t - 600, exp: t - 540 }))).status).toBe(401);
    expect((await session(signed({ ...claims, jti: 'x2', iat: t, exp: t + 60 }))).status).toBe(201);
    // jennys-server signed it. After that, it was changed to the name of a different user.
    const [, sig] = signed({ ...claims, jti: 'x3', iat: t, exp: t + 60 }).split('.');
    const forged = Buffer.from(JSON.stringify({ ...claims, sub: 'admin', jti: 'x3', iat: t, exp: t + 60 }));
    expect((await session(`${forged.toString('base64url')}.${sig}`)).status).toBe(401);
  });

  it('are not available to a user without shares, or to a remote user at the home service', async () => {
    await jennys.register('bob');
    const res = await session(await assertion('bob'));
    expect(res.status).toBe(403);
    expect(error(res)).toBe('nothing_shared');
    // A remote user never gets an assertion. Only their own service can give one.
    expect((await marcels.call('jenny', 'POST', `/peers/1/assertion`)).status).toBe(403);
  });

  it('end when her own service disables her account', async () => {
    const id = jennys.db.get<{ id: number }>("SELECT id FROM users WHERE username = 'jenny'")!.id;
    await jennys.ok('admin', 'POST', `/admin/users/${id}/disable`);
    expect((await marcels.call('jenny', 'GET', '/me')).status).toBe(401);
    await jennys.ok('admin', 'POST', `/admin/users/${id}/enable`);
    await jennys.session('jenny', 'jenny-password');
    marcels.tokens.jenny = ((await session(await assertion())).json as FederationSession).token;
    expect((await marcels.call('jenny', 'GET', '/me')).status).toBe(200);
  });

  it('end when she changes her password at the home service, and start again for a device that is still logged in', async () => {
    await jennys.session('jenny', 'jenny-password', 'lost phone', 'lost');
    const change = (current: string, next: string) =>
      jennys.ok('jenny', 'PATCH', '/me', { password: { current, new: next } });
    await change('jenny-password', 'jenny-password-2');
    expect((await jennys.call('lost', 'GET', '/me')).status).toBe(401);
    expect((await jennys.call('jenny', 'GET', '/me')).status).toBe(200);
    expect((await marcels.call('jenny', 'GET', '/me')).status).toBe(401);
    // The device that changed the password gets a new session there, as the plugin does after a 401.
    marcels.tokens.jenny = ((await session(await assertion())).json as FederationSession).token;
    expect((await marcels.call('jenny', 'GET', '/me')).status).toBe(200);
    await change('jenny-password-2', 'jenny-password');
  });

  it('end when she or the admin ends the session of one device, and start again for the other device', async () => {
    const sessionsAt = (service: Service, who: string, path: string) =>
      service.ok<{ id: number; device_name: string }[]>(who, 'GET', path);
    for (const [who, path] of [
      ['jenny', '/sessions'],
      ['admin', '/admin/sessions'],
    ] as const) {
      await jennys.session('jenny', 'jenny-password', 'lost phone', 'lost');
      marcels.tokens.lost = ((await session(await assertion('lost'))).json as FederationSession).token;
      const lost = (await sessionsAt(jennys, who, path)).find((x) => x.device_name === 'lost phone')!;
      await jennys.ok(who, 'DELETE', `${path}/${lost.id}`);
      expect((await marcels.call('lost', 'GET', '/me')).status, who).toBe(401);
      expect((await jennys.call('lost', 'POST', `/peers/${marcelsPeer}/assertion`)).status).toBe(401);
      marcels.tokens.jenny = ((await session(await assertion())).json as FederationSession).token;
      expect((await marcels.call('jenny', 'GET', '/me')).status).toBe(200);
    }
    // The admin of marcels-server ends her session there. This does not go to other peers.
    const [there] = (await sessionsAt(marcels, 'admin', '/admin/sessions')).filter(
      (x) => (x as { username?: string }).username === 'jenny@jennys-server',
    );
    await marcels.ok('admin', 'DELETE', `/admin/sessions/${there!.id}`);
    expect(marcels.db.all('SELECT * FROM session_ends')).toEqual([]);
    marcels.tokens.jenny = ((await session(await assertion())).json as FederationSession).token;
  });

  describe('when the service that owns the share is off', () => {
    const urlOf = () => jennys.db.get<{ url: string }>('SELECT url FROM peers WHERE id = ?', marcelsPeer)!.url;
    const setUrl = (url: string) => jennys.db.run('UPDATE peers SET url = ? WHERE id = ?', url, marcelsPeer);
    const waiting = () =>
      jennys.db.all<{ username: string }>('SELECT username FROM session_ends WHERE peer_id = ?', marcelsPeer);
    const retry = () => retrySessionEnds(jennys.parts.federation);
    const openSession = async () => {
      marcels.tokens.jenny = ((await session(await assertion())).json as FederationSession).token;
    };
    const atMarcels = async () => (await marcels.call('jenny', 'GET', '/me')).status;
    /** No service listens on this port. */
    const off = async (run: () => Promise<unknown>) => {
      const url = urlOf();
      setUrl('http://127.0.0.1:1');
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await run();
      expect(console.error).toHaveBeenCalled();
      expect(await atMarcels()).toBe(200);
      expect(waiting()).toEqual([{ username: 'jenny' }]);
      await retry();
      expect(waiting()).toHaveLength(1);
      setUrl(url);
    };
    afterEach(() => vi.restoreAllMocks());

    it('end after a new password, when that service answers again', async () => {
      await openSession();
      const change = (current: string, next: string) =>
        jennys.ok('jenny', 'PATCH', '/me', { password: { current, new: next } });
      await off(async () => {
        await change('jenny-password', 'jenny-password-2');
        await change('jenny-password-2', 'jenny-password');
      });
      await retry();
      expect(await atMarcels()).toBe(401);
      expect(waiting()).toEqual([]);
      // The device that is logged in at home gets a new session, and a later retry does not end it.
      await openSession();
      await retry();
      expect(await atMarcels()).toBe(200);
    });

    it('end after the session of one device ended, when that service answers again', async () => {
      await openSession();
      await jennys.session('jenny', 'jenny-password', 'lost phone', 'lost');
      const sessions = await jennys.ok<{ id: number; device_name: string }[]>('jenny', 'GET', '/sessions');
      const lost = sessions.find((x) => x.device_name === 'lost phone')!;
      await off(() => jennys.ok('jenny', 'DELETE', `/sessions/${lost.id}`));
      await retry();
      expect(await atMarcels()).toBe(401);
      expect(waiting()).toEqual([]);
    });

    it('end after the admin resets the login or disables the account', async () => {
      const id = jennys.db.get<{ id: number }>("SELECT id FROM users WHERE username = 'jenny'")!.id;
      for (const action of ['setup-links', 'disable']) {
        await openSession();
        await off(() => jennys.ok('admin', 'POST', `/admin/users/${id}/${action}`, { reset: true }));
        await retry();
        expect(await atMarcels(), action).toBe(401);
        expect(waiting()).toEqual([]);
        if (action === 'disable') await jennys.ok('admin', 'POST', `/admin/users/${id}/enable`);
        const link = await jennys.ok<{ code: string }>('admin', 'POST', `/admin/users/${id}/setup-links`);
        const login = { code: link.code, device_name: 'phone' };
        jennys.tokens.jenny = (await jennys.ok<{ token: string }>(null, 'POST', '/setup', login)).token;
      }
    });

    it('keep no message to a peer that does not know this service, or whose peering ended here', async () => {
      const { url } = marcels;
      const add = (name: string) =>
        jennys.db.run(
          "INSERT INTO peers (name, url, public_key, created_at) VALUES (?, ?, 'k', '2026-12-01')",
          name,
          url,
        ).id;
      const entry = (peerId: number) =>
        jennys.db.run("INSERT INTO session_ends (peer_id, username, created_at) VALUES (?, 'jenny', 't')", peerId);
      const left = (peerId: number) =>
        jennys.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM session_ends WHERE peer_id = ?', peerId)!.n;

      // marcels-server ended the peering and does not know jennys-server any more.
      entry(marcelsPeer);
      marcels.db.run("UPDATE peers SET state = 'ended' WHERE name = 'jennys-server'");
      await retry();
      marcels.db.run("UPDATE peers SET state = 'active' WHERE name = 'jennys-server'");
      expect(left(marcelsPeer)).toBe(0);

      // A different error is not an answer: marcels-server rejects the signature for a different name.
      const other = add('renamed-server');
      entry(other);
      await retry();
      expect(left(other)).toBe(1);
      await jennys.ok('admin', 'DELETE', `/admin/peers/${other}`);
      expect(left(other)).toBe(0);
    });
  });

  it('end with the last share to her', async () => {
    const trip = marcels.db.get<{ id: number }>(
      "SELECT id FROM shares WHERE path = 'Projects/Trip/' AND state = 'active'",
    )!.id;
    await marcels.ok('marcel', 'DELETE', `/shares/${trip}`);
    expect((await marcels.call('jenny', 'GET', '/me')).status).toBe(401);
    expect((await session(await assertion())).status).toBe(201);
  });
});
