import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MeResponse, MountInfo, OwnedShareInfo } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { b64, newRemote, peer, rootVault, startService, type TestService } from './two-services.ts';

// Federation, steps 6 and 7 (docs/federation-plan.md): Marcel, on
// marcels-server, shares folders with Jenny, on jennys-server, who adds them
// to a vault at home.

let root: string;
let marcels: TestService;
let jennys: TestService;
let marcel: string;
let jenny: string;
let repoId: number;
let jennyVault: number;

const meOf = (s: TestService, token: string) => s.ok<MeResponse>(token, 'GET', '/me');
const error = async (res: Response) => ((await res.json()) as { error: string }).error;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-federation-shares-'));
  marcels = await startService(root, 'marcels-server');
  jennys = await startService(root, 'jennys-server');
  await peer(marcels, jennys);
  marcel = await marcels.user('marcel');
  jenny = await jennys.user('jenny');
  const r = await rootVault(marcels, marcel, await newRemote(root, 'marcel'), 'Marcel');
  repoId = r.repoId;
  await marcels.ok(marcel, 'POST', `/mounts/${r.mountId}/changes`, {
    changes: [
      { op: 'create', path: 'Projects/Trip/Packing.md', content: b64('- tent\n') },
      { op: 'create', path: 'Projects/Garden/Seeds.md', content: b64('- beans\n') },
      { op: 'create', path: 'Projects/Books/List.md', content: b64('- Dune\n') },
    ],
  });
  const jr = await rootVault(jennys, jenny, await newRemote(root, 'jenny'), 'Jenny');
  jennyVault = jr.vaultId;
  await jennys.ok(jenny, 'POST', `/mounts/${jr.mountId}/changes`, {
    changes: [{ op: 'create', path: 'Garden/Own.md', content: b64('mine\n') }],
  });
});

afterAll(async () => {
  await marcels?.close();
  await jennys?.close();
  await rm(root, { recursive: true, force: true });
});

const share = (path: string, recipient: string, mode = 'rw') =>
  marcels.call(marcel, 'POST', '/shares', { repo_id: repoId, path, recipient, mode });

describe('offering a share to a user of a peer', () => {
  let shareId: number;

  it('makes her a remote user here and lists the offer at her service', async () => {
    const res = await share('Projects/Trip', 'jenny@jennys-server');
    expect(res.status).toBe(201);
    const info = (await res.json()) as OwnedShareInfo;
    shareId = info.id;
    expect(info).toMatchObject({ recipient: 'jenny@jennys-server', state: 'offered' });

    const row = marcels.db.get<{ id: number; author_name: string; author_email: string; password_hash: string }>(
      "SELECT * FROM users WHERE username = 'jenny@jennys-server'",
    )!;
    expect(row).toMatchObject({
      author_name: 'Jenny',
      author_email: 'jenny@jennys-server.example',
      password_hash: '!',
    });
    expect(marcels.db.get('SELECT COUNT(*) AS n FROM vaults WHERE user_id = ?', row.id)).toEqual({ n: 1 });

    const me = await meOf(jennys, jenny);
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

  it('refuses a user or a service the directory does not know', async () => {
    for (const recipient of ['nobody@jennys-server', 'jenny@elsewhere']) {
      const res = await share('Projects/Garden', recipient);
      expect(res.status, recipient).toBe(404);
    }
    expect((await share('Projects/Garden', 'jenny@')).status).toBe(400);
    expect(marcels.db.get("SELECT COUNT(*) AS n FROM users WHERE username LIKE 'nobody%'")).toEqual({ n: 0 });
  });

  it('carries a change of mode to her service', async () => {
    await marcels.ok(marcel, 'PATCH', `/shares/${shareId}`, { mode: 'ro' });
    expect((await meOf(jennys, jenny)).remote_offers![0]!.mode).toBe('ro');
    await marcels.ok(marcel, 'PATCH', `/shares/${shareId}`, { mode: 'rw' });
    expect((await meOf(jennys, jenny)).remote_offers![0]!.mode).toBe('rw');
  });
});

describe('adding a share from a peer to a vault', () => {
  let offerId: number;
  let mount: MountInfo;

  it('mounts it at the owning service, in her hidden vault, and at home as a remote mount', async () => {
    offerId = (await meOf(jennys, jenny)).remote_offers![0]!.id;
    const res = await jennys.call(jenny, 'POST', `/offers/${offerId}/mounts`, { vault_id: jennyVault, name: 'Trip' });
    expect(res.status).toBe(201);
    mount = (await res.json()) as MountInfo;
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

    const me = await meOf(jennys, jenny);
    expect(me.vaults.find((v) => v.id === jennyVault)!.mounts.find((m) => m.kind === 'remote')).toEqual(mount);
    expect(me.remote_offers![0]!.state).toBe('active');
  });

  it('serves nothing of it at home: the files are at the owning service', async () => {
    expect((await jennys.call(jenny, 'GET', `/mounts/${mount.id}/tree`)).status).toBe(404);
  });

  it('refuses it twice in one vault, and a name the vault has already', async () => {
    const twice = await jennys.call(jenny, 'POST', `/offers/${offerId}/mounts`, {
      vault_id: jennyVault,
      name: 'Trip2',
    });
    expect(twice.status).toBe(409);
    expect(await error(twice)).toBe('already_mounted');

    expect((await share('Projects/Garden', 'jenny@jennys-server')).status).toBe(201);
    const garden = (await meOf(jennys, jenny)).remote_offers!.find((o) => o.folder_name === 'Garden')!;
    // Her repo has a folder Garden already.
    const clash = await jennys.call(jenny, 'POST', `/offers/${garden.id}/mounts`, {
      vault_id: jennyVault,
      name: 'Garden',
    });
    expect(clash.status).toBe(409);
    expect(await error(clash)).toBe('name_clash');
    const named = await jennys.call(jenny, 'POST', `/offers/${garden.id}/mounts`, {
      vault_id: jennyVault,
      name: 'Marcels Garden',
    });
    expect(named.status).toBe(201);
  });

  it('can be renamed at home only', async () => {
    await jennys.ok(jenny, 'PATCH', `/mounts/${mount.id}`, { name: 'Our trip' });
    const me = await meOf(jennys, jenny);
    expect(me.vaults[0]!.mounts.find((m) => m.id === mount.id)!.name).toBe('Our trip');
  });

  it('ends at home when the owner stops sharing', async () => {
    const garden = marcels.db.get<{ id: number }>("SELECT id FROM shares WHERE path = 'Projects/Garden/'")!.id;
    await marcels.ok(marcel, 'DELETE', `/shares/${garden}`);
    const me = await meOf(jennys, jenny);
    expect(me.remote_offers!.map((o) => o.folder_name)).toEqual(['Trip']);
    expect(me.vaults[0]!.mounts.find((m) => m.name === 'Marcels Garden')!.state).toBe('revoked');
  });

  it('ends at the owning service when she leaves it', async () => {
    expect((await share('Projects/Books', 'jenny@jennys-server')).status).toBe(201);
    const books = (await meOf(jennys, jenny)).remote_offers!.find((o) => o.folder_name === 'Books')!;
    expect(await jennys.ok(jenny, 'DELETE', `/offers/${books.id}`)).toEqual({ owner_told: true });
    expect(marcels.db.get("SELECT state FROM shares WHERE path = 'Projects/Books/'")).toEqual({ state: 'revoked' });
    expect((await meOf(jennys, jenny)).remote_offers!.map((o) => o.folder_name)).toEqual(['Trip']);
    // Gone for good: adding it now is refused.
    const late = await jennys.call(jenny, 'POST', `/offers/${books.id}/mounts`, {
      vault_id: jennyVault,
      name: 'Books',
    });
    expect(late.status).toBe(404);
  });

  it('cannot be added once the owner ended it, even when her service missed that', async () => {
    expect((await share('Projects/Books', 'jenny@jennys-server')).status).toBe(201);
    const books = (await meOf(jennys, jenny)).remote_offers!.find((o) => o.folder_name === 'Books')!;
    marcels.db.run("UPDATE shares SET state = 'revoked' WHERE path = 'Projects/Books/' AND state = 'offered'");
    const res = await jennys.call(jenny, 'POST', `/offers/${books.id}/mounts`, { vault_id: jennyVault, name: 'Books' });
    expect(res.status).toBe(410);
    expect((await meOf(jennys, jenny)).remote_offers!.map((o) => o.folder_name)).toEqual(['Trip']);
  });
});
